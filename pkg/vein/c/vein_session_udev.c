#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "vein_session_udev.h"

#include <errno.h>
#include <fcntl.h>
#include <libseat.h>
#include <libudev.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define VEIN_SEAT_RING_CAP 64u
#define VEIN_MAX_SEATS     16u
#define VEIN_MAX_UDEV_MONS 16u

// Handle layout: low 32 bits hold the 1-based slot id (1..16), upper 32 bits
// hold a per-slot generation counter. The generation changes on every reuse of
// a slot, so a stale handle from a closed seat/monitor can never alias a newly
// opened one in the same slot.
#define VEIN_HANDLE_SLOT_MASK 0xFFFFFFFFu

typedef struct {
    struct libseat *seat;
    int32_t active;
    VeinSeatEvent ring[VEIN_SEAT_RING_CAP];
    uint32_t head;
    uint32_t tail;
    uint32_t count;
} VeinSeatCtx;

typedef struct {
    struct udev *udev;
    struct udev_monitor *mon;
    int32_t fd;
} VeinUdevMonCtx;

static VeinSeatCtx *g_seats[VEIN_MAX_SEATS];
static uint32_t g_seat_gen[VEIN_MAX_SEATS];
static VeinUdevMonCtx *g_udev_mons[VEIN_MAX_UDEV_MONS];
static uint32_t g_udev_mon_gen[VEIN_MAX_UDEV_MONS];

// Recursive because libseat callbacks (enable/disable) can fire while a
// handle-holding operation (open/dispatch/close) is in progress on the same
// thread.
static pthread_mutex_t g_tables_mu;
static pthread_once_t g_tables_mu_once = PTHREAD_ONCE_INIT;

static void tables_mu_init(void) {
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0) {
        pthread_mutex_init(&g_tables_mu, NULL);
        return;
    }
    (void)pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE);
    (void)pthread_mutex_init(&g_tables_mu, &attr);
    (void)pthread_mutexattr_destroy(&attr);
}

static void tables_lock(void) {
    (void)pthread_once(&g_tables_mu_once, tables_mu_init);
    (void)pthread_mutex_lock(&g_tables_mu);
}

static void tables_unlock(void) {
    (void)pthread_mutex_unlock(&g_tables_mu);
}

static uint32_t next_handle_gen(uint32_t cur) {
    uint32_t gen = cur + 1u;
    if (gen == 0u) gen = 1u;
    return gen;
}

static uint64_t make_handle(uint32_t slot, uint32_t gen) {
    return ((uint64_t)gen << 32) | (uint64_t)(slot + 1u);
}

static void copy_str_z(uint8_t *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    memset(dst, 0, cap);
    if (!src) return;
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1;
    memcpy(dst, src, n);
}

static void seat_push_event(VeinSeatCtx *ctx, uint32_t kind) {
    if (!ctx) return;
    if (ctx->count == VEIN_SEAT_RING_CAP) {
        ctx->head = (ctx->head + 1u) % VEIN_SEAT_RING_CAP;
        ctx->count--;
    }
    ctx->ring[ctx->tail].kind = kind;
    ctx->ring[ctx->tail]._pad = 0u;
    ctx->tail = (ctx->tail + 1u) % VEIN_SEAT_RING_CAP;
    ctx->count++;
}

static void on_enable_seat(struct libseat *seat, void *userdata) {
    (void)seat;
    VeinSeatCtx *ctx = (VeinSeatCtx *)userdata;
    if (!ctx) return;
    tables_lock();
    ctx->active = 1;
    seat_push_event(ctx, VEIN_SEAT_EV_ENABLE);
    tables_unlock();
}

static void on_disable_seat(struct libseat *seat, void *userdata) {
    VeinSeatCtx *ctx = (VeinSeatCtx *)userdata;
    if (!ctx) return;
    tables_lock();
    ctx->active = 0;
    seat_push_event(ctx, VEIN_SEAT_EV_DISABLE);
    if (seat) {
        int rc = libseat_disable_seat(seat);
        if (rc < 0) {
            int err = errno;
            fprintf(stderr, "vein_session_udev: libseat_disable_seat failed (rc=%d, errno=%d)\n", rc, err);
        }
    }
    tables_unlock();
}

static struct libseat_seat_listener g_seat_listener = {
    .enable_seat = on_enable_seat,
    .disable_seat = on_disable_seat,
};

static VeinSeatCtx *seat_lookup_locked(uint64_t seat_id) {
    uint64_t slot_id = seat_id & (uint64_t)VEIN_HANDLE_SLOT_MASK;
    uint64_t gen = seat_id >> 32;
    if (slot_id == 0u || slot_id > VEIN_MAX_SEATS || gen == 0u) return NULL;
    uint32_t slot = (uint32_t)(slot_id - 1u);
    if ((uint64_t)g_seat_gen[slot] != gen) return NULL;
    return g_seats[slot];
}

static VeinUdevMonCtx *udev_mon_lookup_locked(uint64_t mon_id) {
    uint64_t slot_id = mon_id & (uint64_t)VEIN_HANDLE_SLOT_MASK;
    uint64_t gen = mon_id >> 32;
    if (slot_id == 0u || slot_id > VEIN_MAX_UDEV_MONS || gen == 0u) return NULL;
    uint32_t slot = (uint32_t)(slot_id - 1u);
    if ((uint64_t)g_udev_mon_gen[slot] != gen) return NULL;
    return g_udev_mons[slot];
}

uint64_t vein_seat_open(void) {
    tables_lock();
    uint32_t slot = VEIN_MAX_SEATS;
    for (uint32_t i = 0; i < VEIN_MAX_SEATS; i++) {
        if (!g_seats[i]) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_SEATS) {
        tables_unlock();
        return 0u;
    }

    VeinSeatCtx *ctx = (VeinSeatCtx *)calloc(1, sizeof(VeinSeatCtx));
    if (!ctx) {
        tables_unlock();
        return 0u;
    }

    struct libseat *seat = libseat_open_seat(&g_seat_listener, ctx);
    if (!seat) {
        free(ctx);
        tables_unlock();
        return 0u;
    }
    ctx->seat = seat;
    uint32_t gen = next_handle_gen(g_seat_gen[slot]);
    g_seat_gen[slot] = gen;
    g_seats[slot] = ctx;
    uint64_t handle = make_handle(slot, gen);
    tables_unlock();
    return handle;
}

void vein_seat_close(uint64_t seat_id) {
    if (seat_id == 0) return;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx) {
        tables_unlock();
        return;
    }
    uint32_t slot = (uint32_t)((seat_id & (uint64_t)VEIN_HANDLE_SLOT_MASK) - 1u);
    g_seats[slot] = NULL;
    if (ctx->seat) {
        libseat_close_seat(ctx->seat);
    }
    free(ctx);
    tables_unlock();
}

int32_t vein_seat_get_fd(uint64_t seat_id) {
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    int32_t rc = -1;
    if (ctx && ctx->seat) rc = (int32_t)libseat_get_fd(ctx->seat);
    tables_unlock();
    return rc;
}

int32_t vein_seat_dispatch(uint64_t seat_id, int32_t timeout_ms) {
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -1;
    }
    errno = 0;
    int rc = libseat_dispatch(ctx->seat, timeout_ms);
    int err = errno;
    tables_unlock();
    if (rc < 0) return -(err ? err : EIO);
    return (int32_t)rc;
}

int32_t vein_seat_switch_session(uint64_t seat_id, int32_t session) {
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -1;
    }
    errno = 0;
    int rc = libseat_switch_session(ctx->seat, session);
    int err = errno;
    tables_unlock();
    if (rc < 0) return -(err ? err : EIO);
    return (int32_t)rc;
}

int32_t vein_seat_open_device(uint64_t seat_id, const char *path, int32_t *out_fd) {
    if (!path || !out_fd) return -EINVAL;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -EINVAL;
    }
    int fd = -1;
    errno = 0;
    int dev_id = libseat_open_device(ctx->seat, path, &fd);
    if (dev_id < 0) {
        int err = errno;
        tables_unlock();
        return err ? -err : -EIO;
    }
    *out_fd = (int32_t)fd;
    tables_unlock();
    return (int32_t)dev_id;
}

int32_t vein_seat_close_device(uint64_t seat_id, int32_t device_id) {
    if (device_id < 0) return -EINVAL;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -EINVAL;
    }
    errno = 0;
    int rc = libseat_close_device(ctx->seat, device_id);
    int err = errno;
    tables_unlock();
    if (rc < 0) return -(err ? err : EIO);
    return (int32_t)rc;
}

int32_t vein_seat_pop_event(uint64_t seat_id, VeinSeatEvent *out_ev) {
    if (!out_ev) return -1;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || ctx->count == 0u) {
        tables_unlock();
        return ctx ? 0 : -1;
    }
    *out_ev = ctx->ring[ctx->head];
    ctx->head = (ctx->head + 1u) % VEIN_SEAT_RING_CAP;
    ctx->count--;
    tables_unlock();
    return 1;
}

int32_t vein_seat_name(uint64_t seat_id, uint8_t *out_buf, size_t cap) {
    if (!out_buf || cap == 0) return -1;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -1;
    }
    const char *name = libseat_seat_name(ctx->seat);
    if (!name) {
        tables_unlock();
        return -1;
    }
    if (cap > (size_t)INT32_MAX) cap = (size_t)INT32_MAX;
    size_t n = strlen(name);
    if (n >= cap) n = cap - 1u;
    memcpy(out_buf, name, n);
    out_buf[n] = '\0';
    tables_unlock();
    return (int32_t)n;
}

int32_t vein_seat_is_active(uint64_t seat_id) {
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    int32_t active = ctx ? ctx->active : 0;
    tables_unlock();
    return active;
}

int32_t vein_seat_open_restricted_internal(uint64_t seat_id, const char *path, int32_t *out_fd, int32_t *out_dev_id) {
    if (!path || !out_fd || !out_dev_id) return -EINVAL;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -EINVAL;
    }
    int fd = -1;
    errno = 0;
    int dev_id = libseat_open_device(ctx->seat, path, &fd);
    if (dev_id < 0) {
        int err = errno;
        tables_unlock();
        return err ? -err : -EIO;
    }
    *out_fd = (int32_t)fd;
    *out_dev_id = (int32_t)dev_id;
    tables_unlock();
    return 0;
}

int32_t vein_seat_close_restricted_internal(uint64_t seat_id, int32_t dev_id) {
    if (dev_id < 0) return -EINVAL;
    tables_lock();
    VeinSeatCtx *ctx = seat_lookup_locked(seat_id);
    if (!ctx || !ctx->seat) {
        tables_unlock();
        return -EINVAL;
    }
    errno = 0;
    int rc = libseat_close_device(ctx->seat, dev_id);
    int err = errno;
    tables_unlock();
    if (rc < 0) return -(err ? err : EIO);
    return (int32_t)rc;
}

int32_t vein_seat_socketpair_unix(int32_t *out_fd0, int32_t *out_fd1) {
    if (!out_fd0 || !out_fd1) return -EINVAL;
    int sv[2] = {-1, -1};
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, sv) < 0) {
        return -errno;
    }
    *out_fd0 = (int32_t)sv[0];
    *out_fd1 = (int32_t)sv[1];
    return 0;
}

int32_t vein_seat_fd_read(int32_t fd, uint8_t *buf, size_t cap) {
    if (fd < 0 || (!buf && cap > 0)) return -EINVAL;
    if (cap > (size_t)INT32_MAX) cap = (size_t)INT32_MAX;
    ssize_t n;
    do {
        n = recv(fd, buf, cap, MSG_DONTWAIT);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
        return -errno;
    }
    if (n == 0) return -EPIPE;
    return (int32_t)n;
}

int32_t vein_seat_fd_write(int32_t fd, const uint8_t *buf, size_t len) {
    if (fd < 0 || (!buf && len > 0)) return -EINVAL;
    if (len > (size_t)INT32_MAX) len = (size_t)INT32_MAX;
    ssize_t n;
    do {
        n = send(fd, buf, len, MSG_DONTWAIT | MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
        return -errno;
    }
    return (int32_t)n;
}

int32_t vein_seat_fd_write_with_fd(int32_t fd, const uint8_t *buf, size_t len, int32_t attach_fd) {
    if (fd < 0 || (!buf && len > 0)) return -EINVAL;
    if (attach_fd < 0) return vein_seat_fd_write(fd, buf, len);
    if (len > (size_t)INT32_MAX) len = (size_t)INT32_MAX;

    struct iovec iov;
    iov.iov_base = (void *)buf;
    iov.iov_len = len;
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    char cmsg_buf[CMSG_SPACE(sizeof(int))];
    memset(cmsg_buf, 0, sizeof(cmsg_buf));
    msg.msg_control = cmsg_buf;
    msg.msg_controllen = sizeof(cmsg_buf);
    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;
    cmsg->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(cmsg), &attach_fd, sizeof(int));

    ssize_t n;
    do {
        n = sendmsg(fd, &msg, MSG_DONTWAIT | MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
        return -errno;
    }
    return (int32_t)n;
}

void vein_seat_fd_close(int32_t fd) {
    if (fd >= 0) close(fd);
}

static uint32_t check_boot_vga(struct udev_device *dev) {
    if (!dev) return 0u;
    struct udev_device *parent = udev_device_get_parent(dev);
    if (!parent) return 0u;
    const char *v = udev_device_get_sysattr_value(parent, "boot_vga");
    if (v && v[0] == '1') return 1u;
    return 0u;
}

static int32_t enum_subsystem(const char *subsystem, uint32_t kind, const char *sysname_prefix, VeinUdevDevice *out_devs, uint32_t max_devs) {
    if (!out_devs || max_devs == 0) return 0;
    struct udev *udev = udev_new();
    if (!udev) return -1;

    struct udev_enumerate *en = udev_enumerate_new(udev);
    if (!en) {
        udev_unref(udev);
        return -1;
    }
    if (udev_enumerate_add_match_subsystem(en, subsystem) < 0) {
        udev_enumerate_unref(en);
        udev_unref(udev);
        return -1;
    }
    if (sysname_prefix) {
        if (udev_enumerate_add_match_sysname(en, sysname_prefix) < 0) {
            udev_enumerate_unref(en);
            udev_unref(udev);
            return -1;
        }
    }
    if (udev_enumerate_scan_devices(en) < 0) {
        udev_enumerate_unref(en);
        udev_unref(udev);
        return -1;
    }

    uint32_t count = 0;
    struct udev_list_entry *entries = udev_enumerate_get_list_entry(en);
    struct udev_list_entry *entry = NULL;
    udev_list_entry_foreach(entry, entries) {
        if (count >= max_devs) break;
        const char *path = udev_list_entry_get_name(entry);
        if (!path) continue;
        struct udev_device *dev = udev_device_new_from_syspath(udev, path);
        if (!dev) continue;
        const char *devnode = udev_device_get_devnode(dev);
        const char *sysname = udev_device_get_sysname(dev);
        if (!devnode || !sysname) {
            udev_device_unref(dev);
            continue;
        }
        VeinUdevDevice *dst = &out_devs[count];
        memset(dst, 0, sizeof(*dst));
        dst->devnum = (uint64_t)udev_device_get_devnum(dev);
        dst->kind = kind;
        dst->boot_vga = (kind == VEIN_UDEV_DEV_DRM) ? check_boot_vga(dev) : 0u;
        copy_str_z(dst->devnode, sizeof(dst->devnode), devnode);
        copy_str_z(dst->sysname, sizeof(dst->sysname), sysname);
        copy_str_z(dst->syspath, sizeof(dst->syspath), path);
        count++;
        udev_device_unref(dev);
    }

    udev_enumerate_unref(en);
    udev_unref(udev);
    return (int32_t)count;
}

int32_t vein_udev_enum_drm(VeinUdevDevice *out_devs, uint32_t max_devs) {
    return enum_subsystem("drm", VEIN_UDEV_DEV_DRM, "card[0-9]*", out_devs, max_devs);
}

int32_t vein_udev_enum_input(VeinUdevDevice *out_devs, uint32_t max_devs) {
    return enum_subsystem("input", VEIN_UDEV_DEV_INPUT, "event[0-9]*", out_devs, max_devs);
}

uint64_t vein_udev_monitor_open(const char *subsystem) {
    tables_lock();
    uint32_t slot = VEIN_MAX_UDEV_MONS;
    for (uint32_t i = 0; i < VEIN_MAX_UDEV_MONS; i++) {
        if (!g_udev_mons[i]) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_UDEV_MONS) {
        tables_unlock();
        return 0u;
    }

    struct udev *udev = udev_new();
    if (!udev) {
        tables_unlock();
        return 0u;
    }
    struct udev_monitor *mon = udev_monitor_new_from_netlink(udev, "udev");
    if (!mon) {
        udev_unref(udev);
        tables_unlock();
        return 0u;
    }

    if (subsystem && subsystem[0] != '\0') {
        if (udev_monitor_filter_add_match_subsystem_devtype(mon, subsystem, NULL) < 0) {
            udev_monitor_unref(mon);
            udev_unref(udev);
            tables_unlock();
            return 0u;
        }
    } else {
        if (udev_monitor_filter_add_match_subsystem_devtype(mon, "drm", NULL) < 0 ||
            udev_monitor_filter_add_match_subsystem_devtype(mon, "input", NULL) < 0) {
            udev_monitor_unref(mon);
            udev_unref(udev);
            tables_unlock();
            return 0u;
        }
    }

    if (udev_monitor_enable_receiving(mon) < 0) {
        udev_monitor_unref(mon);
        udev_unref(udev);
        tables_unlock();
        return 0u;
    }

    int fd = udev_monitor_get_fd(mon);
    int flags = (fd >= 0) ? fcntl(fd, F_GETFL, 0) : -1;
    if (fd < 0 || flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        udev_monitor_unref(mon);
        udev_unref(udev);
        tables_unlock();
        return 0u;
    }

    int fd_flags = fcntl(fd, F_GETFD, 0);
    if (fd_flags < 0 || fcntl(fd, F_SETFD, fd_flags | FD_CLOEXEC) < 0) {
        udev_monitor_unref(mon);
        udev_unref(udev);
        tables_unlock();
        return 0u;
    }

    VeinUdevMonCtx *ctx = (VeinUdevMonCtx *)calloc(1, sizeof(VeinUdevMonCtx));
    if (!ctx) {
        udev_monitor_unref(mon);
        udev_unref(udev);
        tables_unlock();
        return 0u;
    }
    ctx->udev = udev;
    ctx->mon = mon;
    ctx->fd = (int32_t)fd;
    uint32_t gen = next_handle_gen(g_udev_mon_gen[slot]);
    g_udev_mon_gen[slot] = gen;
    g_udev_mons[slot] = ctx;
    uint64_t handle = make_handle(slot, gen);
    tables_unlock();
    return handle;
}

void vein_udev_monitor_close(uint64_t mon_id) {
    if (mon_id == 0) return;
    tables_lock();
    VeinUdevMonCtx *ctx = udev_mon_lookup_locked(mon_id);
    if (!ctx) {
        tables_unlock();
        return;
    }
    uint32_t slot = (uint32_t)((mon_id & (uint64_t)VEIN_HANDLE_SLOT_MASK) - 1u);
    g_udev_mons[slot] = NULL;
    if (ctx->mon) udev_monitor_unref(ctx->mon);
    if (ctx->udev) udev_unref(ctx->udev);
    free(ctx);
    tables_unlock();
}

int32_t vein_udev_monitor_get_fd(uint64_t mon_id) {
    tables_lock();
    VeinUdevMonCtx *ctx = udev_mon_lookup_locked(mon_id);
    int32_t fd = ctx ? ctx->fd : -1;
    tables_unlock();
    return fd;
}

int32_t vein_udev_monitor_pop_event(uint64_t mon_id, VeinUdevEvent *out_ev) {
    if (!out_ev) return -1;
    tables_lock();
    VeinUdevMonCtx *ctx = udev_mon_lookup_locked(mon_id);
    if (!ctx || !ctx->mon) {
        tables_unlock();
        return -1;
    }

    struct udev_device *dev = udev_monitor_receive_device(ctx->mon);
    if (!dev) {
        tables_unlock();
        return 0;
    }

    memset(out_ev, 0, sizeof(*out_ev));
    const char *act = udev_device_get_action(dev);
    if (act) {
        if (strcmp(act, "add") == 0) out_ev->action = VEIN_UDEV_ACT_ADD;
        else if (strcmp(act, "remove") == 0) out_ev->action = VEIN_UDEV_ACT_REMOVE;
        else if (strcmp(act, "change") == 0) out_ev->action = VEIN_UDEV_ACT_CHANGE;
    }
    const char *sub = udev_device_get_subsystem(dev);
    if (sub) {
        if (strcmp(sub, "drm") == 0) {
            out_ev->kind = VEIN_UDEV_DEV_DRM;
            out_ev->boot_vga = check_boot_vga(dev);
        } else if (strcmp(sub, "input") == 0) {
            out_ev->kind = VEIN_UDEV_DEV_INPUT;
        }
    }
    out_ev->devnum = (uint64_t)udev_device_get_devnum(dev);
    copy_str_z(out_ev->devnode, sizeof(out_ev->devnode), udev_device_get_devnode(dev));
    copy_str_z(out_ev->sysname, sizeof(out_ev->sysname), udev_device_get_sysname(dev));
    udev_device_unref(dev);
    tables_unlock();
    return 1;
}
