/*
 * ASan/UBSan harness for vein DRM timeline-syncobj helpers.
 *
 * Exercises the production implementations in pkg/vein/c/vein_drm_gbm.c:
 *   - vein_drm_has_syncobj_timeline (DRM_CAP_SYNCOBJ_TIMELINE probe, temp
 *     syncobj create/eventfd ioctl/destroy, eventfd close on all exits)
 *   - vein_drm_syncobj_import / vein_drm_syncobj_destroy
 *   - vein_drm_syncobj_wait / vein_drm_syncobj_wait_poll (timeout 0/positive/
 *     negative mapping to deadline, success/ETIME/hard-error return codes)
 *   - vein_drm_syncobj_export_eventfd (fd flags, eventfd cleanup on ioctl
 *     failure, error fallback when errno is unset)
 *   - vein_drm_syncobj_signal
 *
 * All libdrm syncobj/cap/ioctl calls are replaced with link-local mocks; every
 * other libdrm symbol resolves from the real libraries linked below.
 *
 * Build & run inside `nix develop`:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer $(pkg-config --cflags libdrm gbm) -Ipkg/vein/c \
 *     tests/c_vein_drm_syncobj_asan.c $(pkg-config --libs libdrm gbm) \
 *     -o /tmp/t_syncobj && ASAN_OPTIONS=detect_leaks=1 \
 *     UBSAN_OPTIONS=halt_on_error=1 /tmp/t_syncobj
 */
#define _GNU_SOURCE 1

#include "vein_drm_gbm.c"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define WAIT_FLAGS (DRM_SYNCOBJ_WAIT_FLAGS_WAIT_ALL | DRM_SYNCOBJ_WAIT_FLAGS_WAIT_FOR_SUBMIT)

static int cap_calls;
static int cap_rc;
static int cap_errno;
static uint64_t cap_value;

static int create_calls;
static int create_rc;
static int create_errno;
static uint32_t create_handle;

static int destroy_calls;
static uint32_t destroy_handles[16];

static int fdtoh_calls;
static int fdtoh_rc;
static int fdtoh_errno;
static int fdtoh_last_obj_fd;
static uint32_t fdtoh_handle;

static int wait_calls;
static uint32_t wait_handle;
static uint64_t wait_point;
static unsigned wait_num;
static int64_t wait_timeout_ns;
static unsigned wait_flags;
static int wait_rc;
static int wait_errno;

static int signal_calls;
static uint32_t signal_handle;
static uint64_t signal_point;
static uint32_t signal_count;
static int signal_rc;
static int signal_errno;

static int eventfd_ioctl_calls;
static uint32_t eventfd_ioctl_handle;
static uint32_t eventfd_ioctl_flags;
static uint64_t eventfd_ioctl_point;
static int eventfd_ioctl_fd;
static int eventfd_ioctl_rc;
static int eventfd_ioctl_errno;
static int other_ioctl_calls;

int drmGetCap(int fd, uint64_t capability, uint64_t *value) {
    (void)fd;
    (void)capability;
    cap_calls++;
    if (cap_rc != 0) {
        errno = cap_errno;
        return cap_rc;
    }
    if (value) *value = cap_value;
    return 0;
}

int drmSyncobjCreate(int fd, uint32_t flags, uint32_t *handle) {
    (void)fd;
    (void)flags;
    create_calls++;
    if (create_rc != 0) {
        errno = create_errno;
        return create_rc;
    }
    if (handle) *handle = create_handle;
    return 0;
}

int drmSyncobjDestroy(int fd, uint32_t handle) {
    (void)fd;
    if (destroy_calls < (int)(sizeof(destroy_handles) / sizeof(destroy_handles[0]))) {
        destroy_handles[destroy_calls] = handle;
    }
    destroy_calls++;
    return 0;
}

int drmSyncobjFDToHandle(int fd, int obj_fd, uint32_t *handle) {
    (void)fd;
    fdtoh_calls++;
    fdtoh_last_obj_fd = obj_fd;
    if (fdtoh_rc != 0) {
        errno = fdtoh_errno;
        return fdtoh_rc;
    }
    if (handle) *handle = fdtoh_handle;
    return 0;
}

int drmSyncobjTimelineWait(
    int fd, uint32_t *handles, uint64_t *points, unsigned num_handles,
    int64_t timeout_nsec, unsigned flags, uint32_t *first_signaled
) {
    (void)fd;
    (void)first_signaled;
    wait_calls++;
    wait_handle = (handles && num_handles >= 1u) ? handles[0] : 0u;
    wait_point = (points && num_handles >= 1u) ? points[0] : 0u;
    wait_num = num_handles;
    wait_timeout_ns = timeout_nsec;
    wait_flags = flags;
    if (wait_rc != 0) {
        errno = wait_errno;
        return wait_rc;
    }
    return 0;
}

int drmSyncobjTimelineSignal(
    int fd, const uint32_t *handles, uint64_t *points, uint32_t handle_count
) {
    (void)fd;
    signal_calls++;
    signal_count = handle_count;
    signal_handle = (handles && handle_count >= 1u) ? handles[0] : 0u;
    signal_point = (points && handle_count >= 1u) ? points[0] : 0u;
    if (signal_rc != 0) {
        errno = signal_errno;
        return signal_rc;
    }
    return 0;
}

int drmIoctl(int fd, unsigned long request, void *arg) {
    (void)fd;
    if (request == DRM_IOCTL_SYNCOBJ_EVENTFD) {
        const struct drm_syncobj_eventfd *ev = (const struct drm_syncobj_eventfd *)arg;
        eventfd_ioctl_calls++;
        if (ev) {
            eventfd_ioctl_handle = ev->handle;
            eventfd_ioctl_flags = ev->flags;
            eventfd_ioctl_point = ev->point;
            eventfd_ioctl_fd = ev->fd;
        }
        if (eventfd_ioctl_rc != 0) {
            errno = eventfd_ioctl_errno;
            return eventfd_ioctl_rc;
        }
        return 0;
    }
    other_ioctl_calls++;
    errno = ENOTTY;
    return -1;
}

static int count_open_fds(void) {
    int n = 0;
    for (int fd = 0; fd < 1024; fd++) {
        if (fcntl(fd, F_GETFD) != -1) n++;
    }
    return n;
}

static int64_t monotonic_ns(void) {
    struct timespec ts;
    memset(&ts, 0, sizeof(ts));
    CHECK(clock_gettime(CLOCK_MONOTONIC, &ts) == 0);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static void reset_mocks(void) {
    cap_calls = 0;
    cap_rc = 0;
    cap_errno = 0;
    cap_value = 0u;

    create_calls = 0;
    create_rc = 0;
    create_errno = 0;
    create_handle = 0u;

    destroy_calls = 0;
    memset(destroy_handles, 0, sizeof(destroy_handles));

    fdtoh_calls = 0;
    fdtoh_rc = 0;
    fdtoh_errno = 0;
    fdtoh_last_obj_fd = -1;
    fdtoh_handle = 0u;

    wait_calls = 0;
    wait_handle = 0u;
    wait_point = 0u;
    wait_num = 0u;
    wait_timeout_ns = 0;
    wait_flags = 0u;
    wait_rc = 0;
    wait_errno = 0;

    signal_calls = 0;
    signal_handle = 0u;
    signal_point = 0u;
    signal_count = 0u;
    signal_rc = 0;
    signal_errno = 0;

    eventfd_ioctl_calls = 0;
    eventfd_ioctl_handle = 0u;
    eventfd_ioctl_flags = 0u;
    eventfd_ioctl_point = 0u;
    eventfd_ioctl_fd = -1;
    eventfd_ioctl_rc = 0;
    eventfd_ioctl_errno = 0;
    other_ioctl_calls = 0;
}

static void test_invalid_ids(void) {
    reset_mocks();
    uint64_t bad[] = { 0u, 9u, 1000u, UINT64_MAX };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        uint64_t id = bad[i];
        CHECK(vein_drm_has_syncobj_timeline(id) == 0);
        CHECK(vein_drm_syncobj_import(id, 5) == 0u);
        vein_drm_syncobj_destroy(id, 5u);
        CHECK(vein_drm_syncobj_wait(id, 5u, 1u, 0) == -1);
        CHECK(vein_drm_syncobj_wait_poll(id, 5u, 1u) == -EINVAL);
        CHECK(vein_drm_syncobj_export_eventfd(id, 5u, 1u) == -EINVAL);
        CHECK(vein_drm_syncobj_signal(id, 5u, 1u) == -1);
    }
    CHECK(cap_calls == 0);
    CHECK(create_calls == 0);
    CHECK(destroy_calls == 0);
    CHECK(fdtoh_calls == 0);
    CHECK(wait_calls == 0);
    CHECK(signal_calls == 0);
    CHECK(eventfd_ioctl_calls == 0);
}

static void test_has_timeline(uint64_t drm_id) {
    const int base_fds = count_open_fds();

    // Capability query error and capability absent.
    reset_mocks();
    cap_rc = -1;
    cap_errno = EINVAL;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(cap_calls == 1);
    CHECK(create_calls == 0);

    reset_mocks();
    cap_rc = 0;
    cap_value = 0u;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(cap_calls == 1);
    CHECK(create_calls == 0);

    // Capability present but temp syncobj creation fails.
    reset_mocks();
    cap_value = 1u;
    create_rc = -1;
    create_errno = EPERM;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(cap_calls == 1);
    CHECK(create_calls == 1);
    CHECK(destroy_calls == 0);
    CHECK(eventfd_ioctl_calls == 0);

    // Creation succeeds but returns handle 0: bail without cleanup needed.
    reset_mocks();
    cap_value = 1u;
    create_rc = 0;
    create_handle = 0u;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(create_calls == 1);
    CHECK(destroy_calls == 0);
    CHECK(eventfd_ioctl_calls == 0);

    // Happy path: creates temp syncobj, probes EVENTFD with a fresh eventfd,
    // closes the eventfd and destroys the temp syncobj.
    reset_mocks();
    cap_value = 1u;
    create_handle = 42u;
    eventfd_ioctl_rc = 0;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 1);
    CHECK(cap_calls == 1);
    CHECK(create_calls == 1);
    CHECK(eventfd_ioctl_calls == 1);
    CHECK(eventfd_ioctl_handle == 42u);
    CHECK(eventfd_ioctl_point == 0u);
    CHECK(eventfd_ioctl_flags == 0u);
    CHECK(eventfd_ioctl_fd >= 0);
    CHECK(fcntl(eventfd_ioctl_fd, F_GETFD) == -1 && errno == EBADF);
    CHECK(destroy_calls == 1);
    CHECK(destroy_handles[0] == 42u);
    CHECK(count_open_fds() == base_fds);

    // EVENTFD ioctl failure still destroys the temp syncobj and closes fd.
    reset_mocks();
    cap_value = 1u;
    create_handle = 43u;
    eventfd_ioctl_rc = -1;
    eventfd_ioctl_errno = EACCES;
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(eventfd_ioctl_calls == 1);
    CHECK(eventfd_ioctl_handle == 43u);
    CHECK(eventfd_ioctl_fd >= 0);
    CHECK(fcntl(eventfd_ioctl_fd, F_GETFD) == -1 && errno == EBADF);
    CHECK(destroy_calls == 1);
    CHECK(destroy_handles[0] == 43u);
    CHECK(count_open_fds() == base_fds);
}

static void test_import_destroy(uint64_t drm_id) {
    reset_mocks();
    CHECK(vein_drm_syncobj_import(drm_id, -1) == 0u);
    CHECK(vein_drm_syncobj_import(drm_id, -42) == 0u);
    CHECK(fdtoh_calls == 0);

    fdtoh_rc = -1;
    fdtoh_errno = EBADF;
    CHECK(vein_drm_syncobj_import(drm_id, 8) == 0u);
    CHECK(fdtoh_calls == 1);
    CHECK(fdtoh_last_obj_fd == 8);

    reset_mocks();
    fdtoh_handle = 77u;
    CHECK(vein_drm_syncobj_import(drm_id, 9) == 77u);
    CHECK(fdtoh_calls == 1);
    CHECK(fdtoh_last_obj_fd == 9);

    // Destroy handle guard and forwarding.
    reset_mocks();
    vein_drm_syncobj_destroy(drm_id, 0u);
    CHECK(destroy_calls == 0);
    vein_drm_syncobj_destroy(drm_id, 55u);
    CHECK(destroy_calls == 1);
    CHECK(destroy_handles[0] == 55u);
}

static void test_wait_and_poll(uint64_t drm_id) {
    // handle == 0 guard on live context.
    reset_mocks();
    CHECK(vein_drm_syncobj_wait(drm_id, 0u, 1u, 0) == -1);
    CHECK(vein_drm_syncobj_wait_poll(drm_id, 0u, 1u) == -EINVAL);
    CHECK(wait_calls == 0);

    // timeout_ms == 0 maps to deadline 0.
    reset_mocks();
    wait_rc = 0;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 9u, 0) == 0);
    CHECK(wait_calls == 1);
    CHECK(wait_handle == 5u);
    CHECK(wait_point == 9u);
    CHECK(wait_num == 1u);
    CHECK(wait_flags == WAIT_FLAGS);
    CHECK(wait_timeout_ns == 0);

    // negative timeout_ms also maps to deadline 0.
    reset_mocks();
    wait_rc = 0;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 10u, -1) == 0);
    CHECK(wait_calls == 1);
    CHECK(wait_timeout_ns == 0);
    reset_mocks();
    wait_rc = 0;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 11u, -5000) == 0);
    CHECK(wait_calls == 1);
    CHECK(wait_timeout_ns == 0);

    // positive timeout_ms maps to now_ms * 1e6 offset.
    reset_mocks();
    wait_rc = 0;
    int64_t before = monotonic_ns();
    CHECK(vein_drm_syncobj_wait(drm_id, 6u, 12u, 250) == 0);
    int64_t after = monotonic_ns();
    CHECK(wait_calls == 1);
    CHECK(wait_handle == 6u);
    CHECK(wait_point == 12u);
    CHECK(wait_timeout_ns >= before + 250000000LL);
    CHECK(wait_timeout_ns <= after + 250000000LL);

    // ETIME maps to 1, hard errors to -1.
    reset_mocks();
    wait_rc = -1;
    wait_errno = ETIME;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 1u, 1) == 1);
    wait_errno = EINVAL;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 1u, 1) == -1);
    wait_errno = 0;
    CHECK(vein_drm_syncobj_wait(drm_id, 5u, 1u, 1) == -1);

    // wait_poll always uses timeout_ns == 0 and maps rc/errno.
    reset_mocks();
    wait_rc = 0;
    CHECK(vein_drm_syncobj_wait_poll(drm_id, 7u, 13u) == 1);
    CHECK(wait_calls == 1);
    CHECK(wait_handle == 7u);
    CHECK(wait_point == 13u);
    CHECK(wait_num == 1u);
    CHECK(wait_flags == WAIT_FLAGS);
    CHECK(wait_timeout_ns == 0);

    reset_mocks();
    wait_rc = -1;
    wait_errno = ETIME;
    CHECK(vein_drm_syncobj_wait_poll(drm_id, 7u, 13u) == 0);
    CHECK(wait_timeout_ns == 0);

    wait_rc = -1;
    wait_errno = EBUSY;
    CHECK(vein_drm_syncobj_wait_poll(drm_id, 7u, 13u) == -EBUSY);

    wait_errno = 0;
    CHECK(vein_drm_syncobj_wait_poll(drm_id, 7u, 13u) == -EIO);
}

static void test_export_eventfd(uint64_t drm_id) {
    const int base_fds = count_open_fds();

    reset_mocks();
    CHECK(vein_drm_syncobj_export_eventfd(drm_id, 0u, 1u) == -EINVAL);
    CHECK(eventfd_ioctl_calls == 0);

    // Happy path returns a nonblocking CLOEXEC eventfd bound to handle/point.
    reset_mocks();
    eventfd_ioctl_rc = 0;
    int efd = vein_drm_syncobj_export_eventfd(drm_id, 12u, 34u);
    CHECK(efd >= 0);
    CHECK(eventfd_ioctl_calls == 1);
    CHECK(eventfd_ioctl_handle == 12u);
    CHECK(eventfd_ioctl_point == 34u);
    CHECK(eventfd_ioctl_flags == 0u);
    CHECK(eventfd_ioctl_fd == efd);
    int fl = fcntl(efd, F_GETFL);
    CHECK(fl != -1 && (fl & O_NONBLOCK) != 0);
    int fdfl = fcntl(efd, F_GETFD);
    CHECK(fdfl != -1 && (fdfl & FD_CLOEXEC) != 0);
    CHECK(count_open_fds() == base_fds + 1);
    CHECK(close(efd) == 0);
    CHECK(count_open_fds() == base_fds);

    // ioctl failure closes the eventfd and returns -errno.
    reset_mocks();
    eventfd_ioctl_rc = -1;
    eventfd_ioctl_errno = EINVAL;
    CHECK(vein_drm_syncobj_export_eventfd(drm_id, 12u, 35u) == -EINVAL);
    CHECK(eventfd_ioctl_calls == 1);
    CHECK(eventfd_ioctl_fd >= 0);
    CHECK(fcntl(eventfd_ioctl_fd, F_GETFD) == -1 && errno == EBADF);
    CHECK(count_open_fds() == base_fds);

    // ioctl failure with errno left zero falls back to -ENOTSUP.
    reset_mocks();
    eventfd_ioctl_rc = -1;
    eventfd_ioctl_errno = 0;
    errno = 0;
    CHECK(vein_drm_syncobj_export_eventfd(drm_id, 12u, 36u) == -ENOTSUP);
    CHECK(eventfd_ioctl_calls == 1);
    CHECK(eventfd_ioctl_fd >= 0);
    CHECK(fcntl(eventfd_ioctl_fd, F_GETFD) == -1 && errno == EBADF);
    CHECK(count_open_fds() == base_fds);
}

static void test_signal(uint64_t drm_id) {
    reset_mocks();
    CHECK(vein_drm_syncobj_signal(drm_id, 0u, 1u) == -1);
    CHECK(signal_calls == 0);

    reset_mocks();
    signal_rc = 0;
    CHECK(vein_drm_syncobj_signal(drm_id, 21u, 99u) == 0);
    CHECK(signal_calls == 1);
    CHECK(signal_handle == 21u);
    CHECK(signal_point == 99u);
    CHECK(signal_count == 1u);

    signal_rc = -1;
    signal_errno = EINVAL;
    CHECK(vein_drm_syncobj_signal(drm_id, 21u, 100u) == -1);
    CHECK(signal_calls == 2);
    CHECK(signal_point == 100u);
}

int main(void) {
    const int base_fds = count_open_fds();
    int devfd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    CHECK(devfd >= 0);
    uint64_t drm_id = vein_drm_open_fd(devfd);
    CHECK(drm_id != 0u);

    test_invalid_ids();
    test_has_timeline(drm_id);
    test_import_destroy(drm_id);
    test_wait_and_poll(drm_id);
    test_export_eventfd(drm_id);
    test_signal(drm_id);

    vein_drm_close(drm_id);
    CHECK(vein_drm_has_syncobj_timeline(drm_id) == 0);
    CHECK(close(devfd) == 0);
    CHECK(count_open_fds() == base_fds);

    printf("c_vein_drm_syncobj_asan: OK\n");
    return 0;
}
