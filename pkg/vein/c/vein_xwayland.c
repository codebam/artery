#define _GNU_SOURCE
#include "vein_xwayland.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <xcb/xcb.h>
#include <xcb/composite.h>
#include <xcb/xcb_ewmh.h>
#include <xcb/xcb_icccm.h>
#include <xcb/xfixes.h>
#include <xcb/xproto.h>

#define MAX_XW_WMS 8u

static const char *const k_atom_names[VEIN_ATOM_COUNT] = {
    "WL_SURFACE_ID",
    "WL_SURFACE_SERIAL",
    "_NET_WM_STATE",
    "_NET_WM_STATE_MAXIMIZED_VERT",
    "_NET_WM_STATE_MAXIMIZED_HORZ",
    "_NET_WM_STATE_FULLSCREEN",
    "_NET_WM_STATE_MODAL",
    "_NET_WM_STATE_HIDDEN",
    "_NET_WM_STATE_DEMANDS_ATTENTION",
    "_NET_WM_FULLSCREEN_MONITORS",
    "_NET_WM_MOVERESIZE",
    "_NET_WM_WINDOW_TYPE",
    "_NET_WM_WINDOW_TYPE_NORMAL",
    "_NET_WM_WINDOW_TYPE_DIALOG",
    "_NET_WM_WINDOW_TYPE_UTILITY",
    "_NET_WM_WINDOW_TYPE_POPUP_MENU",
    "_NET_WM_WINDOW_TYPE_DROPDOWN_MENU",
    "_NET_WM_WINDOW_TYPE_TOOLTIP",
    "_NET_WM_WINDOW_TYPE_NOTIFICATION",
    "_NET_WM_WINDOW_TYPE_SPLASH",
    "WM_PROTOCOLS",
    "WM_DELETE_WINDOW",
    "WM_TAKE_FOCUS",
    "CLIPBOARD",
    "PRIMARY",
    "TARGETS",
    "UTF8_STRING",
    "INCR",
    "XdndAware",
    "XdndEnter",
    "XdndPosition",
    "XdndStatus",
    "XdndDrop",
    "XdndFinished",
    "XdndSelection",
    "XdndTypeList",
    "XdndActionCopy",
    "XdndActionMove",
    "_XSETTINGS_S0",
    "_XSETTINGS_SETTINGS",
    "_NET_WM_NAME",
    "_NET_ACTIVE_WINDOW",
    "WM_CHANGE_STATE",
    "WM_NAME",
    "WM_CLASS",
    "WM_NORMAL_HINTS",
    "WM_TRANSIENT_FOR",
    "_GTK_FRAME_EXTENTS",
    "text/plain",
    "text/plain;charset=utf-8",
    "STRING",
    "ATOM",
};

typedef struct {
    xcb_connection_t *conn;
    xcb_ewmh_connection_t ewmh;
    int ewmh_ready;
    xcb_window_t root;
    xcb_window_t wm_window;
    xcb_window_t xsettings_window;
    xcb_atom_t atoms[VEIN_ATOM_COUNT];
    uint8_t xfixes_event_base;
    uint8_t xfixes_ready;
    uint32_t gen;
    uint8_t in_use;
} VeinXwWm;

static VeinXwWm g_wms[MAX_XW_WMS];
static uint32_t g_next_gen = 1u;

static VeinXwWm *get_wm(uint64_t wm_id) {
    if (wm_id == 0u) return NULL;
    uint32_t idx = (uint32_t)(wm_id & 0xffffffffu);
    uint32_t gen = (uint32_t)(wm_id >> 32);
    if (idx >= MAX_XW_WMS) return NULL;
    if (!g_wms[idx].in_use || g_wms[idx].gen != gen) return NULL;
    return &g_wms[idx];
}

static int clear_cloexec(int fd) {
    if (fd < 0) return -1;
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFD, flags & ~FD_CLOEXEC);
}

static int set_nonblock(int fd) {
    if (fd < 0) return -1;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) < 0) return -1;
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000L);
}

int32_t vein_xw_probe_ei_portal(void) {
    enum { PROBE_TIMEOUT_MS = 3000 };
    int pfd[2];
    if (pipe2(pfd, O_CLOEXEC) < 0) return 0;

    pid_t pid = fork();
    if (pid < 0) {
        close(pfd[0]);
        close(pfd[1]);
        return 0;
    }
    if (pid == 0) {
        close(pfd[0]);
        if (pfd[1] != STDOUT_FILENO) {
            if (dup2(pfd[1], STDOUT_FILENO) < 0) _exit(127);
        } else if (clear_cloexec(STDOUT_FILENO) < 0) {
            _exit(127);
        }
        if (pfd[1] != STDERR_FILENO) {
            if (dup2(pfd[1], STDERR_FILENO) < 0) _exit(127);
        } else if (clear_cloexec(STDERR_FILENO) < 0) {
            _exit(127);
        }
        if (pfd[1] != STDOUT_FILENO && pfd[1] != STDERR_FILENO) close(pfd[1]);
        char *const argv[] = { "Xwayland", "-help", NULL };
        execvp("Xwayland", argv);
        _exit(127);
    }

    close(pfd[1]);
    if (set_nonblock(pfd[0]) < 0) {
        close(pfd[0]);
        kill(pid, SIGKILL);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
        return 0;
    }

    char buf[8192];
    size_t used = 0;
    int timed_out = 0;
    int io_failed = 0;
    int64_t start_ms = monotonic_ms();

    while (used + 1 < sizeof(buf)) {
        int wait_ms = PROBE_TIMEOUT_MS;
        if (start_ms >= 0) {
            int64_t now = monotonic_ms();
            int64_t rem = (now >= 0) ? (start_ms + PROBE_TIMEOUT_MS - now) : 0;
            if (rem <= 0) {
                timed_out = 1;
                break;
            }
            wait_ms = (rem > PROBE_TIMEOUT_MS) ? PROBE_TIMEOUT_MS : (int)rem;
        }

        struct pollfd pf;
        pf.fd = pfd[0];
        pf.events = POLLIN;
        pf.revents = 0;
        int pr = poll(&pf, 1, wait_ms);
        if (pr < 0) {
            if (errno == EINTR) continue;
            io_failed = 1;
            break;
        }
        if (pr == 0) {
            timed_out = 1;
            break;
        }
        if (pf.revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t n = read(pfd[0], buf + used, sizeof(buf) - 1 - used);
            if (n > 0) {
                used += (size_t)n;
                continue;
            }
            if (n == 0) break; // EOF
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
            io_failed = 1;
            break;
        }
    }
    buf[used] = '\0';
    close(pfd[0]);

    // Reap with a bounded grace period so a child that closed its stdio but hung
    // in exit handlers cannot block the compositor either. On timeout, kill now.
    int status = 0;
    int reaped = 0;
    int64_t reap_start = monotonic_ms();
    for (int iter = 0; !timed_out && !io_failed && iter < 200; iter++) {
        pid_t r = waitpid(pid, &status, WNOHANG);
        if (r == pid) {
            reaped = 1;
            break;
        }
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (reap_start >= 0) {
            int64_t now = monotonic_ms();
            if (now >= 0 && now - reap_start >= 1000) break;
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 10 * 1000 * 1000L };
        nanosleep(&ts, NULL);
    }
    if (!reaped) {
        kill(pid, SIGKILL);
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    }

    if (timed_out || !reaped || io_failed) return 0;
    return strstr(buf, "-enable-ei-portal") != NULL ? 1 : 0;
}

int32_t vein_xw_socketpair(int32_t *out_fd0, int32_t *out_fd1) {
    if (!out_fd0 || !out_fd1) return -EINVAL;
    int fds[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) < 0) {
        return -errno;
    }
    *out_fd0 = fds[0];
    *out_fd1 = fds[1];
    return 0;
}

int32_t vein_xw_pipe(int32_t *out_read_fd, int32_t *out_write_fd) {
    if (!out_read_fd || !out_write_fd) return -1;
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) < 0) {
        return -1;
    }
    if (set_nonblock(fds[0]) < 0) {
        close(fds[0]);
        close(fds[1]);
        return -1;
    }
    *out_read_fd = fds[0];
    *out_write_fd = fds[1];
    return 0;
}

#define XW_ENV_BUF_SIZE 4096
#define XW_ENV_STORAGE_SLOTS 4

static void add_env_if_set(
    char *envp[], int *count, int max_count, const char *name,
    char storage[][XW_ENV_BUF_SIZE], int storage_cap, int *scount
) {
    if (*count >= max_count - 1 || *scount >= storage_cap) return;
    const char *val = getenv(name);
    if (!val || val[0] == '\0') return;
    int n = snprintf(storage[*scount], XW_ENV_BUF_SIZE, "%s=%s", name, val);
    if (n < 0 || n >= XW_ENV_BUF_SIZE) return;
    envp[(*count)++] = storage[*scount];
    (*scount)++;
}

int32_t vein_xw_spawn(
    int32_t wm_fd,
    int32_t wl_fd,
    int32_t display_write_fd,
    int32_t listen_fd,
    int32_t enable_ei_portal,
    int32_t dpi,
    int32_t cursor_size,
    const char *xwayland_bin,
    int32_t *out_pid
) {
    if (wm_fd < 0 || wl_fd < 0 || display_write_fd < 0 || !out_pid) return -1;
    const char *bin = (xwayland_bin && xwayland_bin[0] != '\0') ? xwayland_bin : "Xwayland";

    // Construct argv and envp in the parent BEFORE fork() so the post-fork child
    // performs no malloc/snprintf/getenv calls before execvpe().
    char wm_str[16];
    char dfd_str[16];
    char lfd_str[16];
    char dpi_str[16];
    char ws_env[32];
    char cs_env[32];
    char env_storage[XW_ENV_STORAGE_SLOTS][XW_ENV_BUF_SIZE];
    char *argv[24];
    char *envp[16];
    int argc = 0;
    int ec = 0;
    int sc = 0;

    snprintf(wm_str, sizeof(wm_str), "%d", wm_fd);
    snprintf(dfd_str, sizeof(dfd_str), "%d", display_write_fd);
    snprintf(ws_env, sizeof(ws_env), "WAYLAND_SOCKET=%d", wl_fd);
    snprintf(dpi_str, sizeof(dpi_str), "%d", dpi);
    if (listen_fd >= 0) snprintf(lfd_str, sizeof(lfd_str), "%d", listen_fd);
    if (cursor_size > 0) snprintf(cs_env, sizeof(cs_env), "XCURSOR_SIZE=%d", cursor_size);

    argv[argc++] = (char *)bin;
    // When listen_fd < 0, omit a display number and rely on -displayfd: Xwayland
    // then allocates a free display atomically instead of racing on /tmp/.X*-lock.
    argv[argc++] = "-rootless";
    argv[argc++] = "-terminate";
    argv[argc++] = "-core";
    if (listen_fd >= 0) {
        argv[argc++] = "-listenfd";
        argv[argc++] = lfd_str;
    }
    argv[argc++] = "-wm";
    argv[argc++] = wm_str;
    argv[argc++] = "-displayfd";
    argv[argc++] = dfd_str;
    if (dpi > 0) {
        argv[argc++] = "-dpi";
        argv[argc++] = dpi_str;
    }
    if (enable_ei_portal) {
        argv[argc++] = "-enable-ei-portal";
    }
    argv[argc] = NULL;

    // Clean environment: PATH, XDG_RUNTIME_DIR, optional DBUS_SESSION_BUS_ADDRESS,
    // WAYLAND_SOCKET, and isolated XCURSOR_SIZE
    add_env_if_set(envp, &ec, 16, "PATH", env_storage, XW_ENV_STORAGE_SLOTS, &sc);
    add_env_if_set(envp, &ec, 16, "XDG_RUNTIME_DIR", env_storage, XW_ENV_STORAGE_SLOTS, &sc);
    add_env_if_set(envp, &ec, 16, "DBUS_SESSION_BUS_ADDRESS", env_storage, XW_ENV_STORAGE_SLOTS, &sc);
    envp[ec++] = ws_env;
    if (cursor_size > 0) {
        envp[ec++] = cs_env;
    }
    envp[ec] = NULL;

    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        if (clear_cloexec(wm_fd) < 0) _exit(126);
        if (clear_cloexec(wl_fd) < 0) _exit(126);
        if (clear_cloexec(display_write_fd) < 0) _exit(126);
        if (listen_fd >= 0 && clear_cloexec(listen_fd) < 0) _exit(126);

        execvpe(bin, argv, envp);
        _exit(127);
    }

    *out_pid = (int32_t)pid;
    return 0;
}

int32_t vein_xw_read_display_fd(int32_t read_fd, int32_t timeout_ms, uint8_t *out_buf, size_t out_cap) {
    if (read_fd < 0 || timeout_ms < 0 || !out_buf || out_cap == 0) return -1;

    int64_t start_ms = monotonic_ms();
    int64_t deadline_ms = start_ms >= 0 ? start_ms + (int64_t)timeout_ms : -1;
    size_t used = 0;
    int first_poll = 1;
    int timed_out = 0;
    int eof = 0;

    while (used < out_cap) {
        int wait_ms = timeout_ms;
        if (!first_poll) {
            if (deadline_ms >= 0) {
                int64_t now = monotonic_ms();
                if (now < 0) return -1;
                int64_t remaining = deadline_ms - now;
                if (remaining <= 0) {
                    timed_out = 1;
                    break;
                }
                wait_ms = remaining > (int64_t)INT32_MAX ? INT32_MAX : (int)remaining;
            }
        }
        first_poll = 0;

        struct pollfd pfd;
        pfd.fd = read_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, wait_ms);
        if (pr < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (pr == 0) {
            timed_out = 1;
            break;
        }
        if (pfd.revents & (POLLERR | POLLNVAL)) return -1;
        if (pfd.revents & POLLHUP) eof = 1;
        if (!(pfd.revents & (POLLIN | POLLHUP))) return -1;

        int complete = 0;
        for (;;) {
            if (used >= out_cap) break;
            ssize_t n = read(read_fd, out_buf + used, out_cap - used);
            if (n > 0) {
                used += (size_t)n;
                uint8_t *nl = memchr(out_buf, '\n', used);
                if (nl) {
                    used = (size_t)(nl - out_buf);
                    complete = 1;
                    break;
                }
                continue;
            }
            if (n == 0) {
                eof = 1;
                break;
            }
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            return -1;
        }
        if (complete || eof || used >= out_cap) break;
    }

    if (timed_out) {
        // A display number is only valid once its newline arrived; never return
        // a partial value when the deadline expires mid-number.
        return used == 0 ? 0 : -1;
    }
    while (used > 0 && (out_buf[used - 1] == '\n' || out_buf[used - 1] == '\r')) {
        used--;
    }
    if (used > (size_t)INT32_MAX) used = (size_t)INT32_MAX;
    return (int32_t)used;
}

int32_t vein_xw_waitpid(int32_t pid, int32_t nohang, int32_t *out_status) {
    if (pid <= 0) return -EINVAL;
    int status = 0;
    int opts = nohang ? WNOHANG : 0;
    pid_t r;
    do {
        r = waitpid((pid_t)pid, &status, opts);
    } while (r < 0 && errno == EINTR && !nohang);
    int err = r < 0 ? errno : 0;
    if (out_status) *out_status = status;
    if (r < 0) return -err;
    return (int32_t)r;
}

int32_t vein_xw_kill(int32_t pid, int32_t sig) {
    if (pid <= 0) return -EINVAL;
    if (sig < 0) return -EINVAL;
    if (kill((pid_t)pid, sig) < 0) {
        int err = errno;
        // Preserve the distinction between ESRCH (no such process) and
        // EPERM (insufficient permission) for callers.
        return -err;
    }
    return 0;
}

void vein_xw_sleep_ms(int32_t ms) {
    if (ms <= 0) return;
    struct timespec req;
    req.tv_sec = (time_t)(ms / 1000);
    req.tv_nsec = (long)(ms % 1000) * 1000000L;
    struct timespec rem;
    while (nanosleep(&req, &rem) < 0 && errno == EINTR) {
        req = rem;
    }
}

void vein_xw_close_fd(int32_t fd) {
    if (fd >= 0) close(fd);
}

uint64_t vein_xw_wm_connect(int32_t wm_fd) {
    if (wm_fd < 0) return 0u;
    uint32_t slot = MAX_XW_WMS;
    for (uint32_t i = 0; i < MAX_XW_WMS; i++) {
        if (!g_wms[i].in_use) {
            slot = i;
            break;
        }
    }
    // Always consume wm_fd on both success and failure (matching
    // xcb_connect_to_fd, which owns the fd and closes it on xcb_disconnect).
    if (slot == MAX_XW_WMS) {
        close(wm_fd);
        return 0u;
    }

    xcb_connection_t *conn = xcb_connect_to_fd(wm_fd, NULL);
    if (!conn || xcb_connection_has_error(conn)) {
        if (conn) xcb_disconnect(conn);
        return 0u;
    }

    int fd = xcb_get_file_descriptor(conn);
    if (set_nonblock(fd) < 0) {
        xcb_disconnect(conn);
        return 0u;
    }

    const xcb_setup_t *setup = xcb_get_setup(conn);
    if (!setup) {
        xcb_disconnect(conn);
        return 0u;
    }
    xcb_screen_iterator_t it = xcb_setup_roots_iterator(setup);
    xcb_screen_t *screen = it.data;
    if (!screen) {
        xcb_disconnect(conn);
        return 0u;
    }

    VeinXwWm *wm = &g_wms[slot];
    memset(wm, 0, sizeof(*wm));
    wm->conn = conn;
    wm->root = screen->root;
    wm->gen = g_next_gen++;
    if (g_next_gen == 0u) g_next_gen = 1u;
    wm->in_use = 1u;

    // Initialize EWMH
    xcb_intern_atom_cookie_t *ewmh_cookies = xcb_ewmh_init_atoms(conn, &wm->ewmh);
    if (ewmh_cookies && xcb_ewmh_init_atoms_replies(&wm->ewmh, ewmh_cookies, NULL)) {
        wm->ewmh_ready = 1;
    }

    // Batch-intern all required atoms
    xcb_intern_atom_cookie_t cookies[VEIN_ATOM_COUNT];
    for (uint32_t i = 0; i < VEIN_ATOM_COUNT; i++) {
        cookies[i] = xcb_intern_atom(conn, 0, (uint16_t)strlen(k_atom_names[i]), k_atom_names[i]);
    }
    for (uint32_t i = 0; i < VEIN_ATOM_COUNT; i++) {
        xcb_intern_atom_reply_t *rep = xcb_intern_atom_reply(conn, cookies[i], NULL);
        if (rep) {
            wm->atoms[i] = rep->atom;
            free(rep);
        }
    }

    // Select WM substructure events on root
    uint32_t mask = XCB_EVENT_MASK_SUBSTRUCTURE_REDIRECT
                  | XCB_EVENT_MASK_SUBSTRUCTURE_NOTIFY
                  | XCB_EVENT_MASK_PROPERTY_CHANGE;
    xcb_void_cookie_t attr_cookie = xcb_change_window_attributes_checked(
        conn, wm->root, XCB_CW_EVENT_MASK, &mask
    );
    xcb_generic_error_t *attr_err = xcb_request_check(conn, attr_cookie);
    if (attr_err) {
        free(attr_err);
        if (wm->ewmh_ready) {
            xcb_ewmh_connection_wipe(&wm->ewmh);
            wm->ewmh_ready = 0;
        }
        xcb_disconnect(conn);
        wm->conn = NULL;
        wm->in_use = 0u;
        return 0u;
    }

    // Redirect root subwindows for rootless Xwayland wl_surface backing &
    // pointer-constraint / xwayland_shell_v1 surface association.
    const xcb_query_extension_reply_t *comp_ext = xcb_get_extension_data(conn, &xcb_composite_id);
    if (comp_ext && comp_ext->present) {
        xcb_composite_query_version_cookie_t cck = xcb_composite_query_version(conn, 0, 4);
        xcb_composite_query_version_reply_t *crep = xcb_composite_query_version_reply(conn, cck, NULL);
        if (crep) {
            free(crep);
            xcb_composite_redirect_subwindows(conn, wm->root, XCB_COMPOSITE_REDIRECT_MANUAL);
        }
    }

    // Create hidden WM owner window & xsettings owner window
    wm->wm_window = xcb_generate_id(conn);
    xcb_create_window(
        conn, XCB_COPY_FROM_PARENT, wm->wm_window, wm->root,
        0, 0, 1, 1, 0,
        XCB_WINDOW_CLASS_INPUT_ONLY,
        XCB_COPY_FROM_PARENT,
        0, NULL
    );

    wm->xsettings_window = xcb_generate_id(conn);
    xcb_create_window(
        conn, XCB_COPY_FROM_PARENT, wm->xsettings_window, wm->root,
        0, 0, 1, 1, 0,
        XCB_WINDOW_CLASS_INPUT_ONLY,
        XCB_COPY_FROM_PARENT,
        0, NULL
    );

    // Request PropertyNotify on the WM requestor window for INCR selection/XDND
    // transfers, and advertise the root window as an XDND v5 target so X11
    // drag sources can deliver Enter/Position/Drop messages to the compositor.
    {
        uint32_t wm_mask = XCB_EVENT_MASK_PROPERTY_CHANGE;
        xcb_change_window_attributes(conn, wm->wm_window, XCB_CW_EVENT_MASK, &wm_mask);
        uint32_t xdnd_version = 5u;
        xcb_change_property(
            conn, XCB_PROP_MODE_REPLACE, wm->root,
            wm->atoms[VEIN_ATOM_XDND_AWARE], XCB_ATOM_ATOM, 32, 1u, &xdnd_version
        );
    }

    if (wm->ewmh_ready) {
        xcb_ewmh_set_supporting_wm_check(&wm->ewmh, wm->root, wm->wm_window);
        xcb_ewmh_set_supporting_wm_check(&wm->ewmh, wm->wm_window, wm->wm_window);
        xcb_ewmh_set_wm_name(&wm->ewmh, wm->wm_window, 4, "vein");
        xcb_atom_t supported[] = {
            wm->atoms[VEIN_ATOM_NET_WM_STATE],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_VERT],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_HORZ],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_FULLSCREEN],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_MODAL],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_HIDDEN],
            wm->atoms[VEIN_ATOM_NET_WM_STATE_DEMANDS_ATTN],
            wm->atoms[VEIN_ATOM_NET_WM_FULLSCREEN_MONITORS],
            wm->atoms[VEIN_ATOM_NET_WM_MOVERESIZE],
            wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE],
            wm->atoms[VEIN_ATOM_NET_WM_NAME],
            wm->atoms[VEIN_ATOM_NET_ACTIVE_WINDOW],
        };
        if (wm->ewmh.nb_screens > 0) {
            xcb_ewmh_set_supported(&wm->ewmh, 0, sizeof(supported) / sizeof(supported[0]), supported);
        }
    }

    // Initialize XFixes so we get SelectionNotify whenever ANY X11 client takes
    // or relinquishes CLIPBOARD / PRIMARY (even when WM didn't previously own it).
    const xcb_query_extension_reply_t *xf_ext = xcb_get_extension_data(conn, &xcb_xfixes_id);
    if (xf_ext && xf_ext->present) {
        xcb_xfixes_query_version_cookie_t vck = xcb_xfixes_query_version(conn, 5, 0);
        xcb_xfixes_query_version_reply_t *vrep = xcb_xfixes_query_version_reply(conn, vck, NULL);
        if (vrep) {
            if (vrep->major_version >= 1) {
                wm->xfixes_event_base = xf_ext->first_event;
                wm->xfixes_ready = 1u;
                uint32_t xf_mask = XCB_XFIXES_SELECTION_EVENT_MASK_SET_SELECTION_OWNER
                                 | XCB_XFIXES_SELECTION_EVENT_MASK_SELECTION_WINDOW_DESTROY
                                 | XCB_XFIXES_SELECTION_EVENT_MASK_SELECTION_CLIENT_CLOSE;
                xcb_xfixes_select_selection_input(conn, wm->wm_window, wm->atoms[VEIN_ATOM_CLIPBOARD], xf_mask);
                xcb_xfixes_select_selection_input(conn, wm->wm_window, wm->atoms[VEIN_ATOM_PRIMARY], xf_mask);
            }
            free(vrep);
        }
    }

    xcb_flush(conn);
    return ((uint64_t)wm->gen << 32) | (uint64_t)slot;
}

void vein_xw_wm_disconnect(uint64_t wm_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm) return;
    if (wm->ewmh_ready) {
        xcb_ewmh_connection_wipe(&wm->ewmh);
        wm->ewmh_ready = 0;
    }
    if (wm->conn) {
        xcb_disconnect(wm->conn);
        wm->conn = NULL;
    }
    wm->in_use = 0u;
}

int32_t vein_xw_wm_fd(uint64_t wm_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    return xcb_get_file_descriptor(wm->conn);
}

uint32_t vein_xw_wm_root(uint64_t wm_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm) return 0u;
    return wm->root;
}

uint32_t vein_xw_wm_window(uint64_t wm_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm) return 0u;
    return wm->wm_window;
}

uint32_t vein_xw_wm_atom(uint64_t wm_id, uint32_t atom_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || atom_id >= VEIN_ATOM_COUNT) return 0u;
    return wm->atoms[atom_id];
}

int32_t vein_xw_wm_poll_event(uint64_t wm_id, VeinX11Event *out_ev) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !out_ev) return -1;
    memset(out_ev, 0, sizeof(*out_ev));

    if (xcb_connection_has_error(wm->conn)) return -1;

    xcb_generic_event_t *ev = xcb_poll_for_event(wm->conn);
    if (!ev) return 0;

    uint8_t rt = ev->response_type & ~0x80u;
    if (wm->xfixes_ready && rt == (uint8_t)(wm->xfixes_event_base + XCB_XFIXES_SELECTION_NOTIFY)) {
        xcb_xfixes_selection_notify_event_t *e = (xcb_xfixes_selection_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_XFIXES_SEL_NOTIFY;
        out_ev->window = e->owner;
        out_ev->parent = e->window;
        out_ev->atom = e->selection;
        out_ev->data0 = e->subtype;
        out_ev->data1 = e->timestamp;
        out_ev->data2 = e->selection_timestamp;
        free(ev);
        return 1;
    }
    switch (rt) {
    case XCB_CREATE_NOTIFY: {
        xcb_create_notify_event_t *e = (xcb_create_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_CREATE_NOTIFY;
        out_ev->window = e->window;
        out_ev->parent = e->parent;
        out_ev->x = e->x;
        out_ev->y = e->y;
        out_ev->width = e->width;
        out_ev->height = e->height;
        out_ev->override_redirect = e->override_redirect;
        break;
    }
    case XCB_MAP_REQUEST: {
        xcb_map_request_event_t *e = (xcb_map_request_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_MAP_REQUEST;
        out_ev->window = e->window;
        out_ev->parent = e->parent;
        break;
    }
    case XCB_MAP_NOTIFY: {
        xcb_map_notify_event_t *e = (xcb_map_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_MAP_NOTIFY;
        out_ev->window = e->window;
        out_ev->override_redirect = e->override_redirect;
        break;
    }
    case XCB_CONFIGURE_REQUEST: {
        xcb_configure_request_event_t *e = (xcb_configure_request_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_CONFIGURE_REQUEST;
        out_ev->window = e->window;
        out_ev->parent = e->parent;
        out_ev->x = e->x;
        out_ev->y = e->y;
        out_ev->width = e->width;
        out_ev->height = e->height;
        out_ev->value_mask = e->value_mask;
        out_ev->data0 = e->sibling;
        out_ev->data1 = e->stack_mode;
        break;
    }
    case XCB_CONFIGURE_NOTIFY: {
        xcb_configure_notify_event_t *e = (xcb_configure_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_CONFIGURE_NOTIFY;
        out_ev->window = e->window;
        out_ev->x = e->x;
        out_ev->y = e->y;
        out_ev->width = e->width;
        out_ev->height = e->height;
        out_ev->override_redirect = e->override_redirect;
        break;
    }
    case XCB_DESTROY_NOTIFY: {
        xcb_destroy_notify_event_t *e = (xcb_destroy_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_DESTROY_NOTIFY;
        out_ev->window = e->window;
        break;
    }
    case XCB_UNMAP_NOTIFY: {
        xcb_unmap_notify_event_t *e = (xcb_unmap_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_UNMAP_NOTIFY;
        out_ev->window = e->window;
        break;
    }
    case XCB_PROPERTY_NOTIFY: {
        xcb_property_notify_event_t *e = (xcb_property_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_PROPERTY_NOTIFY;
        out_ev->window = e->window;
        out_ev->atom = e->atom;
        out_ev->data0 = e->state;
        out_ev->data1 = e->time;
        break;
    }
    case XCB_CLIENT_MESSAGE: {
        xcb_client_message_event_t *e = (xcb_client_message_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_CLIENT_MESSAGE;
        out_ev->window = e->window;
        out_ev->atom = e->type;
        out_ev->data0 = e->data.data32[0];
        out_ev->data1 = e->data.data32[1];
        out_ev->data2 = e->data.data32[2];
        out_ev->data3 = e->data.data32[3];
        out_ev->data4 = e->data.data32[4];
        break;
    }
    case XCB_FOCUS_IN: {
        xcb_focus_in_event_t *e = (xcb_focus_in_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_FOCUS_IN;
        out_ev->window = e->event;
        out_ev->data0 = e->mode;
        out_ev->data1 = e->detail;
        break;
    }
    case XCB_FOCUS_OUT: {
        xcb_focus_out_event_t *e = (xcb_focus_out_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_FOCUS_OUT;
        out_ev->window = e->event;
        out_ev->data0 = e->mode;
        out_ev->data1 = e->detail;
        break;
    }
    case XCB_SELECTION_REQUEST: {
        xcb_selection_request_event_t *e = (xcb_selection_request_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_SELECTION_REQUEST;
        out_ev->window = e->owner;
        out_ev->parent = e->requestor;
        out_ev->atom = e->selection;
        out_ev->target = e->target;
        out_ev->data0 = e->property;
        out_ev->data1 = e->time;
        break;
    }
    case XCB_SELECTION_NOTIFY: {
        xcb_selection_notify_event_t *e = (xcb_selection_notify_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_SELECTION_NOTIFY;
        out_ev->window = e->requestor;
        out_ev->atom = e->selection;
        out_ev->target = e->target;
        out_ev->data0 = e->property;
        out_ev->data1 = e->time;
        break;
    }
    case XCB_SELECTION_CLEAR: {
        xcb_selection_clear_event_t *e = (xcb_selection_clear_event_t *)ev;
        out_ev->kind = VEIN_X11_EV_SELECTION_CLEAR;
        out_ev->window = e->owner;
        out_ev->atom = e->selection;
        out_ev->data0 = e->time;
        break;
    }
    case 0: {
        xcb_generic_error_t *err = (xcb_generic_error_t *)ev;
        out_ev->kind = VEIN_X11_EV_ERROR;
        out_ev->window = err->resource_id;
        out_ev->data0 = err->error_code;
        out_ev->data1 = err->major_code;
        out_ev->data2 = err->minor_code;
        break;
    }
    default:
        out_ev->kind = VEIN_X11_EV_NONE;
        break;
    }

    free(ev);
    return 1;
}

int32_t vein_xw_wm_flush(uint64_t wm_id) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_map_window(uint64_t wm_id, uint32_t win) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    xcb_map_window(wm->conn, win);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_unmap_window(uint64_t wm_id, uint32_t win) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    xcb_unmap_window(wm->conn, win);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_configure_window(uint64_t wm_id, uint32_t win, int32_t x, int32_t y, uint32_t w, uint32_t h, uint32_t mask) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    uint32_t values[4];
    int n = 0;
    uint16_t applied = 0;
    if (mask & XCB_CONFIG_WINDOW_X) {
        values[n++] = (uint32_t)x;
        applied |= XCB_CONFIG_WINDOW_X;
    }
    if (mask & XCB_CONFIG_WINDOW_Y) {
        values[n++] = (uint32_t)y;
        applied |= XCB_CONFIG_WINDOW_Y;
    }
    if (mask & XCB_CONFIG_WINDOW_WIDTH) {
        values[n++] = w > 0u ? w : 1u;
        applied |= XCB_CONFIG_WINDOW_WIDTH;
    }
    if (mask & XCB_CONFIG_WINDOW_HEIGHT) {
        values[n++] = h > 0u ? h : 1u;
        applied |= XCB_CONFIG_WINDOW_HEIGHT;
    }
    if (applied != 0) {
        xcb_configure_window(wm->conn, win, applied, values);
    }
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_set_focus(uint64_t wm_id, uint32_t win, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    xcb_set_input_focus(wm->conn, XCB_INPUT_FOCUS_POINTER_ROOT, win ? win : XCB_INPUT_FOCUS_NONE, time);
    if (win) {
        xcb_client_message_event_t ev;
        memset(&ev, 0, sizeof(ev));
        ev.response_type = XCB_CLIENT_MESSAGE;
        ev.window = win;
        ev.type = wm->atoms[VEIN_ATOM_WM_PROTOCOLS];
        ev.format = 32;
        ev.data.data32[0] = wm->atoms[VEIN_ATOM_WM_TAKE_FOCUS];
        ev.data.data32[1] = time;
        xcb_send_event(wm->conn, 0, win, XCB_EVENT_MASK_NO_EVENT, (const char *)&ev);
    }
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_send_delete(uint64_t wm_id, uint32_t win, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_client_message_event_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.response_type = XCB_CLIENT_MESSAGE;
    ev.window = win;
    ev.type = wm->atoms[VEIN_ATOM_WM_PROTOCOLS];
    ev.format = 32;
    ev.data.data32[0] = wm->atoms[VEIN_ATOM_WM_DELETE_WINDOW];
    ev.data.data32[1] = time;
    xcb_send_event(wm->conn, 0, win, XCB_EVENT_MASK_NO_EVENT, (const char *)&ev);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_grab_keyboard(uint64_t wm_id, uint32_t win, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_grab_keyboard_cookie_t ck = xcb_grab_keyboard(
        wm->conn, 0, win, time, XCB_GRAB_MODE_ASYNC, XCB_GRAB_MODE_ASYNC
    );
    xcb_grab_keyboard_reply_t *rep = xcb_grab_keyboard_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int32_t ok = (rep->status == XCB_GRAB_STATUS_SUCCESS) ? 0 : -(int32_t)rep->status;
    free(rep);
    return ok;
}

int32_t vein_xw_wm_ungrab_keyboard(uint64_t wm_id, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    xcb_ungrab_keyboard(wm->conn, time);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_get_property_u32(uint64_t wm_id, uint32_t win, uint32_t atom_id, uint32_t *out_val) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !out_val || atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_get_property_cookie_t ck = xcb_get_property(wm->conn, 0, win, wm->atoms[atom_id], XCB_ATOM_CARDINAL, 0, 1);
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int len = xcb_get_property_value_length(rep);
    int32_t rc = -1;
    if (rep->format == 32 && rep->type == XCB_ATOM_CARDINAL && len >= 4 && (len % 4) == 0) {
        uint32_t val = 0;
        memcpy(&val, xcb_get_property_value(rep), 4);
        *out_val = val;
        rc = 0;
    }
    free(rep);
    return rc;
}

int32_t vein_xw_wm_get_property_u64(uint64_t wm_id, uint32_t win, uint32_t atom_id, uint64_t *out_val) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !out_val || atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_get_property_cookie_t ck = xcb_get_property(wm->conn, 0, win, wm->atoms[atom_id], XCB_ATOM_CARDINAL, 0, 2);
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int32_t rc = -1;
    int len = xcb_get_property_value_length(rep);
    if (rep->format == 32 && rep->type == XCB_ATOM_CARDINAL && len >= 8 && (len % 4) == 0) {
        uint32_t parts[2] = { 0, 0 };
        memcpy(parts, xcb_get_property_value(rep), 8);
        *out_val = ((uint64_t)parts[1] << 32) | (uint64_t)parts[0];
        rc = 0;
    }
    free(rep);
    return rc;
}

int32_t vein_xw_wm_get_property_text(uint64_t wm_id, uint32_t win, uint32_t atom_id, uint8_t *out_buf, size_t out_cap) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !out_buf || out_cap == 0 || atom_id >= VEIN_ATOM_COUNT) return -1;
    size_t max_copy = out_cap;
    if (max_copy > (size_t)INT32_MAX) max_copy = (size_t)INT32_MAX;
    uint32_t long_len = (uint32_t)((max_copy + 3u) / 4u);
    if (long_len == 0u) long_len = 1u;
    xcb_get_property_cookie_t ck = xcb_get_property(
        wm->conn, 0, win, wm->atoms[atom_id], XCB_GET_PROPERTY_TYPE_ANY, 0, long_len
    );
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int len = xcb_get_property_value_length(rep);
    if (len < 0) {
        free(rep);
        return -1;
    }
    size_t copy = (size_t)len;
    if (copy > out_cap) copy = out_cap;
    if (copy > (size_t)INT32_MAX) copy = (size_t)INT32_MAX;
    if (copy > 0) {
        memcpy(out_buf, xcb_get_property_value(rep), copy);
    }
    free(rep);
    return (int32_t)copy;
}

int32_t vein_xw_wm_get_window_attrs(
    uint64_t wm_id,
    uint32_t win,
    int32_t *out_x,
    int32_t *out_y,
    int32_t *out_w,
    int32_t *out_h,
    uint32_t *out_override_redirect
) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_get_geometry_cookie_t gck = xcb_get_geometry(wm->conn, win);
    xcb_get_window_attributes_cookie_t ack = xcb_get_window_attributes(wm->conn, win);
    xcb_get_geometry_reply_t *grep = xcb_get_geometry_reply(wm->conn, gck, NULL);
    xcb_get_window_attributes_reply_t *arep = xcb_get_window_attributes_reply(wm->conn, ack, NULL);
    if (!grep || !arep) {
        free(grep);
        free(arep);
        return -1;
    }
    if (out_x) *out_x = grep->x;
    if (out_y) *out_y = grep->y;
    if (out_w) *out_w = grep->width;
    if (out_h) *out_h = grep->height;
    if (out_override_redirect) *out_override_redirect = arep->override_redirect;
    free(grep);
    free(arep);
    return 0;
}

int32_t vein_xw_wm_set_net_wm_state(uint64_t wm_id, uint32_t win, uint32_t flags) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_atom_t states[6];
    uint32_t n = 0;
    if (flags & VEIN_X11_STATE_MAXIMIZED_VERT) states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_VERT];
    if (flags & VEIN_X11_STATE_MAXIMIZED_HORZ) states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_HORZ];
    if (flags & VEIN_X11_STATE_FULLSCREEN)     states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_FULLSCREEN];
    if (flags & VEIN_X11_STATE_MODAL)          states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_MODAL];
    if (flags & VEIN_X11_STATE_HIDDEN)         states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_HIDDEN];
    if (flags & VEIN_X11_STATE_DEMANDS_ATTN)   states[n++] = wm->atoms[VEIN_ATOM_NET_WM_STATE_DEMANDS_ATTN];
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, win,
        wm->atoms[VEIN_ATOM_NET_WM_STATE], XCB_ATOM_ATOM, 32, n, states
    );
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_set_xsettings(uint64_t wm_id, const uint8_t *data, size_t data_len) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !data) return -1;
    if (data_len > (size_t)UINT32_MAX) return -1;
    xcb_atom_t prop = wm->atoms[VEIN_ATOM_XSETTINGS_SETTINGS];
    xcb_atom_t sel = wm->atoms[VEIN_ATOM_XSETTINGS_S0];
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, wm->xsettings_window,
        prop, prop, 8, (uint32_t)data_len, data
    );
    xcb_set_selection_owner(wm->conn, wm->xsettings_window, sel, XCB_CURRENT_TIME);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_set_selection_owner(uint64_t wm_id, uint32_t sel_atom_id, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || sel_atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_set_selection_owner(wm->conn, wm->wm_window, wm->atoms[sel_atom_id], time);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_clear_selection_owner(uint64_t wm_id, uint32_t sel_atom_id, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || sel_atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_set_selection_owner(wm->conn, XCB_NONE, wm->atoms[sel_atom_id], time);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_get_selection_owner(uint64_t wm_id, uint32_t sel_atom_id, uint32_t *out_owner) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !out_owner || sel_atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_get_selection_owner_cookie_t ck = xcb_get_selection_owner(wm->conn, wm->atoms[sel_atom_id]);
    xcb_get_selection_owner_reply_t *rep = xcb_get_selection_owner_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    *out_owner = rep->owner;
    free(rep);
    return 0;
}

int32_t vein_xw_wm_convert_selection(uint64_t wm_id, uint32_t sel_atom_id, uint32_t target_atom, uint32_t prop_atom, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || sel_atom_id >= VEIN_ATOM_COUNT) return -1;
    xcb_convert_selection(wm->conn, wm->wm_window, wm->atoms[sel_atom_id], target_atom, prop_atom, time);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_change_property_bytes(uint64_t wm_id, uint32_t win, uint32_t prop_atom, uint32_t type_atom, const uint8_t *data, size_t data_len) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    if (!data && data_len > 0) return -1;
    if (data_len > (size_t)UINT32_MAX) return -1;
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, win, prop_atom, type_atom, 8, (uint32_t)data_len, data
    );
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_change_property_atoms(uint64_t wm_id, uint32_t win, uint32_t prop_atom, const uint32_t *atoms, size_t count) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    if (!atoms && count > 0) return -1;
    if (count > (size_t)UINT32_MAX) return -1;
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, win, prop_atom, XCB_ATOM_ATOM, 32, (uint32_t)count, atoms
    );
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_change_property_u32(uint64_t wm_id, uint32_t win, uint32_t prop_atom, uint32_t type_atom, uint32_t val) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, win, prop_atom, type_atom, 32, 1u, &val
    );
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_delete_property(uint64_t wm_id, uint32_t win, uint32_t prop_atom) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_delete_property(wm->conn, win, prop_atom);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_get_property_bytes(
    uint64_t wm_id,
    uint32_t win,
    uint32_t prop_atom,
    int32_t delete_prop,
    uint32_t *out_type,
    uint32_t *out_format,
    uint32_t *out_after,
    uint8_t *out_buf,
    size_t out_cap
) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    size_t max_copy = out_cap;
    if (max_copy > (size_t)INT32_MAX) max_copy = (size_t)INT32_MAX;
    uint32_t long_len = (uint32_t)((max_copy + 3u) / 4u);
    if (long_len == 0u) long_len = 1u;
    xcb_get_property_cookie_t ck = xcb_get_property(
        wm->conn, delete_prop ? 1 : 0, win, prop_atom, XCB_GET_PROPERTY_TYPE_ANY, 0u, long_len
    );
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    if (out_type) *out_type = rep->type;
    if (out_format) *out_format = rep->format;
    if (out_after) *out_after = rep->bytes_after;
    int len = xcb_get_property_value_length(rep);
    if (len < 0) len = 0;
    size_t copy = (out_buf && max_copy > 0) ? ((size_t)len < max_copy ? (size_t)len : max_copy) : 0u;
    if (copy > (size_t)INT32_MAX) copy = (size_t)INT32_MAX;
    if (copy > 0) {
        memcpy(out_buf, xcb_get_property_value(rep), copy);
    }
    free(rep);
    return (int32_t)copy;
}

int32_t vein_xw_wm_get_property_atoms(uint64_t wm_id, uint32_t win, uint32_t prop_atom, uint32_t *out_atoms, size_t max_atoms) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win || !out_atoms || max_atoms == 0) return -1;
    size_t long_len = max_atoms;
    if (long_len > (size_t)UINT32_MAX) long_len = (size_t)UINT32_MAX;
    xcb_get_property_cookie_t ck = xcb_get_property(
        wm->conn, 0, win, prop_atom, XCB_ATOM_ATOM, 0u, (uint32_t)long_len
    );
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int len = xcb_get_property_value_length(rep);
    if (rep->format != 32 || rep->type != XCB_ATOM_ATOM || len < 0 || (len % 4) != 0) {
        free(rep);
        return -1;
    }
    size_t count = (size_t)len / 4u;
    if (count > max_atoms) count = max_atoms;
    if (count > (size_t)INT32_MAX) count = (size_t)INT32_MAX;
    if (count > 0) {
        memcpy(out_atoms, xcb_get_property_value(rep), count * 4u);
    }
    free(rep);
    return (int32_t)count;
}

int32_t vein_xw_wm_send_selection_notify(uint64_t wm_id, uint32_t requestor, uint32_t selection, uint32_t target, uint32_t property, uint32_t time) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !requestor) return -1;
    xcb_selection_notify_event_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.response_type = XCB_SELECTION_NOTIFY;
    ev.requestor = requestor;
    ev.selection = selection;
    ev.target = target;
    ev.property = property;
    ev.time = time;
    xcb_send_event(wm->conn, 0, requestor, XCB_EVENT_MASK_NO_EVENT, (const char *)&ev);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_select_window_events(uint64_t wm_id, uint32_t win, uint32_t is_or) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win || win == wm->root || win == wm->wm_window || win == wm->xsettings_window) return -1;
    uint32_t mask = XCB_EVENT_MASK_PROPERTY_CHANGE;
    if (!is_or) {
        mask |= XCB_EVENT_MASK_STRUCTURE_NOTIFY;
    }
    xcb_change_window_attributes(wm->conn, win, XCB_CW_EVENT_MASK, &mask);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_get_wm_class(uint64_t wm_id, uint32_t win, uint8_t *out_name, size_t name_cap, uint8_t *out_class, size_t class_cap) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_icccm_get_wm_class_reply_t rep;
    if (!xcb_icccm_get_wm_class_reply(wm->conn, xcb_icccm_get_wm_class(wm->conn, win), &rep, NULL)) {
        return -1;
    }
    int32_t rc = 0;
    if (out_name && name_cap > 0) {
        size_t n = rep.instance_name ? strlen(rep.instance_name) : 0u;
        if (n >= name_cap) n = name_cap - 1u;
        if (n > 0) memcpy(out_name, rep.instance_name, n);
        out_name[n] = '\0';
        rc = (int32_t)n;
    }
    if (out_class && class_cap > 0) {
        size_t c = rep.class_name ? strlen(rep.class_name) : 0u;
        if (c >= class_cap) c = class_cap - 1u;
        if (c > 0) memcpy(out_class, rep.class_name, c);
        out_class[c] = '\0';
    }
    xcb_icccm_get_wm_class_reply_wipe(&rep);
    return rc;
}

int32_t vein_xw_wm_get_size_hints(
    uint64_t wm_id,
    uint32_t win,
    uint32_t *out_flags,
    int32_t *out_min_w,
    int32_t *out_min_h,
    int32_t *out_max_w,
    int32_t *out_max_h
) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_size_hints_t hints;
    memset(&hints, 0, sizeof(hints));
    if (!xcb_icccm_get_wm_normal_hints_reply(wm->conn, xcb_icccm_get_wm_normal_hints(wm->conn, win), &hints, NULL)) {
        return -1;
    }
    uint32_t f = 0u;
    if (hints.flags & XCB_ICCCM_SIZE_HINT_P_MIN_SIZE) f |= 1u;
    if (hints.flags & XCB_ICCCM_SIZE_HINT_P_MAX_SIZE) f |= 2u;
    if (out_flags) *out_flags = f;
    if (out_min_w) *out_min_w = hints.min_width;
    if (out_min_h) *out_min_h = hints.min_height;
    if (out_max_w) *out_max_w = hints.max_width;
    if (out_max_h) *out_max_h = hints.max_height;
    return 0;
}

int32_t vein_xw_wm_get_transient_for(uint64_t wm_id, uint32_t win, uint32_t *out_parent) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win || !out_parent) return -1;
    xcb_window_t parent = XCB_NONE;
    if (!xcb_icccm_get_wm_transient_for_reply(wm->conn, xcb_icccm_get_wm_transient_for(wm->conn, win), &parent, NULL)) {
        *out_parent = 0u;
        return -1;
    }
    *out_parent = parent;
    return 0;
}

typedef int (*XwAtomMatchFn)(const VeinXwWm *wm, uint32_t atom, void *ctx);

// Scan an XCB_ATOM_ATOM property across all pages (P32/bytes_after) in bounded
// chunks so matches past the first 16 atoms are never dropped. Returns 1 if
// match() reported a hit, 0 if exhausted, -1 on malformed property/error.
static int32_t xw_scan_atom_property(
    VeinXwWm *wm,
    uint32_t win,
    xcb_atom_t prop_atom,
    XwAtomMatchFn match,
    void *ctx
) {
    enum { XW_ATOM_CHUNK = 64u };
    uint32_t offset = 0u;
    for (;;) {
        xcb_get_property_cookie_t ck = xcb_get_property(
            wm->conn, 0, win, prop_atom, XCB_ATOM_ATOM, offset, XW_ATOM_CHUNK
        );
        xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
        if (!rep) return -1;
        int len = xcb_get_property_value_length(rep);
        if (rep->type == XCB_ATOM_NONE && rep->format == 0 && len == 0) {
            // Property does not exist on this window: no atoms.
            free(rep);
            return 0;
        }
        if (rep->format != 32 || rep->type != XCB_ATOM_ATOM || len < 0 || (len % 4) != 0) {
            free(rep);
            return -1;
        }
        const uint8_t *raw = (const uint8_t *)xcb_get_property_value(rep);
        size_t count = (size_t)len / 4u;
        int matched = 0;
        for (size_t i = 0; i < count; i++) {
            uint32_t atom = 0u;
            memcpy(&atom, raw + i * 4u, 4u);
            if (match(wm, atom, ctx)) {
                matched = 1;
                break;
            }
        }
        if (matched) {
            free(rep);
            return 1;
        }
        uint32_t after = rep->bytes_after;
        free(rep);
        if (after == 0u || count == 0u) return 0;
        if (offset > UINT32_MAX - (uint32_t)count) return -1;
        offset += (uint32_t)count;
    }
}

static int xw_match_net_wm_state(const VeinXwWm *wm, uint32_t atom, void *ctx) {
    uint32_t *flags = (uint32_t *)ctx;
    if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_VERT]) *flags |= VEIN_X11_STATE_MAXIMIZED_VERT;
    else if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_MAXIMIZED_HORZ]) *flags |= VEIN_X11_STATE_MAXIMIZED_HORZ;
    else if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_FULLSCREEN]) *flags |= VEIN_X11_STATE_FULLSCREEN;
    else if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_MODAL]) *flags |= VEIN_X11_STATE_MODAL;
    else if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_HIDDEN]) *flags |= VEIN_X11_STATE_HIDDEN;
    else if (atom == wm->atoms[VEIN_ATOM_NET_WM_STATE_DEMANDS_ATTN]) *flags |= VEIN_X11_STATE_DEMANDS_ATTN;
    return 0;
}

static int xw_match_window_type_floating(const VeinXwWm *wm, uint32_t atom, void *ctx) {
    (void)ctx;
    return atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_DIALOG]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_UTILITY]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_POPUP_MENU]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_DROPDOWN]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_TOOLTIP]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_NOTIF]
        || atom == wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE_SPLASH];
}

int32_t vein_xw_wm_get_net_wm_state(uint64_t wm_id, uint32_t win, uint32_t *out_flags) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win || !out_flags) return -1;
    uint32_t flags = 0u;
    int32_t rc = xw_scan_atom_property(wm, win, wm->atoms[VEIN_ATOM_NET_WM_STATE], xw_match_net_wm_state, &flags);
    if (rc < 0) return -1;
    *out_flags = flags;
    return 0;
}

int32_t vein_xw_wm_get_window_type_floating(uint64_t wm_id, uint32_t win) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return 0;
    int32_t rc = xw_scan_atom_property(
        wm, win, wm->atoms[VEIN_ATOM_NET_WM_WINDOW_TYPE], xw_match_window_type_floating, NULL
    );
    return rc > 0 ? 1 : 0;
}

int32_t vein_xw_wm_get_fullscreen_monitors(uint64_t wm_id, uint32_t win, uint32_t *out_top, uint32_t *out_bottom, uint32_t *out_left, uint32_t *out_right) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    xcb_get_property_cookie_t ck = xcb_get_property(
        wm->conn, 0, win, wm->atoms[VEIN_ATOM_NET_WM_FULLSCREEN_MONITORS], XCB_ATOM_CARDINAL, 0u, 4u
    );
    xcb_get_property_reply_t *rep = xcb_get_property_reply(wm->conn, ck, NULL);
    if (!rep) return -1;
    int32_t rc = -1;
    int len = xcb_get_property_value_length(rep);
    if (rep->format == 32 && rep->type == XCB_ATOM_CARDINAL && len >= 16 && (len % 4) == 0) {
        uint32_t vals[4];
        memcpy(vals, xcb_get_property_value(rep), 16);
        if (out_top) *out_top = vals[0];
        if (out_bottom) *out_bottom = vals[1];
        if (out_left) *out_left = vals[2];
        if (out_right) *out_right = vals[3];
        rc = 0;
    }
    free(rep);
    return rc;
}

int32_t vein_xw_wm_set_active_window(uint64_t wm_id, uint32_t win) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn) return -1;
    xcb_change_property(
        wm->conn, XCB_PROP_MODE_REPLACE, wm->root,
        wm->atoms[VEIN_ATOM_NET_ACTIVE_WINDOW], XCB_ATOM_WINDOW, 32, 1u, &win
    );
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_warp_pointer(uint64_t wm_id, uint32_t win, int32_t x, int32_t y) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win) return -1;
    if (x < (int32_t)INT16_MIN || x > (int32_t)INT16_MAX ||
        y < (int32_t)INT16_MIN || y > (int32_t)INT16_MAX) {
        return -1;
    }
    xcb_warp_pointer(wm->conn, XCB_NONE, win, 0, 0, 0, 0, (int16_t)x, (int16_t)y);
    return xcb_flush(wm->conn);
}

int32_t vein_xw_wm_send_client_message(
    uint64_t wm_id,
    uint32_t win,
    uint32_t message_type,
    uint32_t data0,
    uint32_t data1,
    uint32_t data2,
    uint32_t data3,
    uint32_t data4
) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !win || !message_type) return -1;
    xcb_client_message_event_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.response_type = XCB_CLIENT_MESSAGE;
    ev.window = win;
    ev.type = message_type;
    ev.format = 32;
    ev.data.data32[0] = data0;
    ev.data.data32[1] = data1;
    ev.data.data32[2] = data2;
    ev.data.data32[3] = data3;
    ev.data.data32[4] = data4;
    xcb_send_event(wm->conn, 0, win, XCB_EVENT_MASK_NO_EVENT, (const char *)&ev);
    return xcb_flush(wm->conn);
}

uint32_t vein_xw_wm_atom_name(uint64_t wm_id, const char *name) {
    VeinXwWm *wm = get_wm(wm_id);
    if (!wm || !wm->conn || !name || name[0] == '\0') return 0u;
    size_t len = strnlen(name, 256u);
    if (len == 0u || len >= 256u) return 0u;
    xcb_intern_atom_cookie_t ck = xcb_intern_atom(wm->conn, 0, (uint16_t)len, name);
    xcb_intern_atom_reply_t *rep = xcb_intern_atom_reply(wm->conn, ck, NULL);
    if (!rep) return 0u;
    uint32_t atom = rep->atom;
    free(rep);
    return atom;
}
