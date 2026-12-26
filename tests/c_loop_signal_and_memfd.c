// Standalone ASan/UBSan harness for pkg/vein/c/vein_loop.c + vein_wl_core.c:
// signalfd SIGUSR1 handling (restoring the original process signal mask on exit),
// poll decoding of VEIN_LOOP_EV_SIGNAL, memfd create/truncate/write/close helpers,
// and socketpair + wl_shm client hello/attach against an in-process vein_wl_core
// display. No external display server or hardware required.
#define _GNU_SOURCE
#include "vein_loop.h"
#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"

#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define REQUIRE(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        return 1; \
    } \
} while (0)

static int test_signal_signalfd_and_poll(void) {
    sigset_t oldmask;
    sigset_t curmask;
    if (sigprocmask(SIG_SETMASK, NULL, &oldmask) != 0) {
        fprintf(stderr, "FAIL: could not read original sigmask\n");
        return 1;
    }

    int rc = 1;
    int32_t sfd = -1;
    int32_t epfd = -1;

#define SCHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        goto cleanup; \
    } \
} while (0)

    sfd = vein_loop_signal_create(VEIN_LOOP_SIG_USR1);
    SCHECK(sfd >= 0);
    SCHECK(vein_loop_signal_read(-1) == -EINVAL);

    // SIGUSR1 must be blocked process-wide by vein_loop_signal_create.
    SCHECK(sigprocmask(SIG_SETMASK, NULL, &curmask) == 0);
    SCHECK(sigismember(&curmask, SIGUSR1) == 1);

    // Empty signalfd reads return 0.
    SCHECK(vein_loop_signal_read(sfd) == 0);

    // Direct read path: raise SIGUSR1, consume it via signalfd.
    SCHECK(kill(getpid(), SIGUSR1) == 0);
    SCHECK(vein_loop_signal_read(sfd) == SIGUSR1);
    SCHECK(vein_loop_signal_read(sfd) == 0);

    // Poll decode path: epoll-wait on the signalfd yields VEIN_LOOP_EV_SIGNAL.
    epfd = vein_loop_epoll_create();
    SCHECK(epfd >= 0);
    SCHECK(vein_loop_epoll_add(epfd, sfd, VEIN_LOOP_IN, 0x5164ULL) == 0);
    SCHECK(kill(getpid(), SIGUSR1) == 0);

    VeinRawLoopEvent evs[4];
    memset(evs, 0, sizeof(evs));
    int32_t n = vein_loop_poll(epfd, 500, evs, 4u, -1, sfd, -1);
    SCHECK(n == 1);
    SCHECK(evs[0].kind == VEIN_LOOP_EV_SIGNAL);
    SCHECK(evs[0].signal_no == SIGUSR1);
    SCHECK(evs[0].fd == sfd);
    SCHECK(evs[0].token == 0x5164ULL);
    SCHECK((evs[0].events_mask & VEIN_LOOP_IN) == VEIN_LOOP_IN);

    // All raised SIGUSR1 instances were consumed by signalfd.
    SCHECK(vein_loop_signal_read(sfd) == 0);
    sigset_t pending;
    SCHECK(sigpending(&pending) == 0);
    SCHECK(sigismember(&pending, SIGUSR1) == 0);

    SCHECK(vein_loop_epoll_del(epfd, sfd) == 0);
    rc = 0;

cleanup:
#undef SCHECK
    if (epfd >= 0) vein_loop_epoll_close(epfd);
    if (sfd >= 0) vein_loop_close_fd(sfd);
    if (sigprocmask(SIG_SETMASK, &oldmask, NULL) != 0) {
        fprintf(stderr, "FAIL: could not restore original sigmask\n");
        rc = 1;
    }
    if (rc == 0) {
        // Confirm the restored mask matches the saved mask signal-for-signal.
        if (sigprocmask(SIG_SETMASK, NULL, &curmask) != 0) {
            fprintf(stderr, "FAIL: could not read restored sigmask\n");
            return 1;
        }
        for (int sig = 1; sig < NSIG; sig++) {
            if (sigismember(&curmask, sig) != sigismember(&oldmask, sig)) {
                fprintf(stderr, "FAIL: sigmask mismatch at signal %d after restore\n", sig);
                return 1;
            }
        }
    }
    return rc;
}

static int test_memfd_helpers(void) {
    REQUIRE(vein_loop_test_memfd_truncate(-1, 4096u) == -EINVAL);
    REQUIRE(vein_loop_test_memfd_write(-1, 0u, (const uint8_t *)"x", 1u) == -EINVAL);

    const uint8_t data[4] = {0x11u, 0x22u, 0x33u, 0x44u};
    int32_t fd = vein_loop_test_memfd_create("vein-loop-memfd", 4096u);
    REQUIRE(fd >= 0);

    REQUIRE(vein_loop_test_memfd_write(fd, 0u, data, sizeof(data)) == (int32_t)sizeof(data));
    REQUIRE(vein_loop_test_memfd_write(fd, 0u, NULL, 4u) == -EINVAL);
    REQUIRE(vein_loop_test_memfd_write(fd, 0u, NULL, 0u) == 0);

    uint8_t back[4] = {0};
    REQUIRE(pread(fd, back, sizeof(back), 0) == (ssize_t)sizeof(back));
    REQUIRE(memcmp(back, data, sizeof(data)) == 0);

    struct stat st;
    memset(&st, 0, sizeof(st));
    REQUIRE(fstat(fd, &st) == 0);
    REQUIRE(st.st_size == 4096);

    REQUIRE(vein_loop_test_memfd_truncate(fd, 128u) == 0);
    memset(&st, 0, sizeof(st));
    REQUIRE(fstat(fd, &st) == 0);
    REQUIRE(st.st_size == 128);

    REQUIRE(vein_loop_test_memfd_truncate(fd, 8192u) == 0);
    memset(&st, 0, sizeof(st));
    REQUIRE(fstat(fd, &st) == 0);
    REQUIRE(st.st_size == 8192);

    vein_loop_test_memfd_close(fd);
    // Closed immediate fd (no allocation in between) must fail cleanly.
    REQUIRE(vein_loop_test_memfd_truncate(fd, 1u) == -EBADF);
    vein_loop_test_memfd_close(-1);

    // NULL name and zero initial size are accepted.
    int32_t fd2 = vein_loop_test_memfd_create(NULL, 0u);
    REQUIRE(fd2 >= 0);
    REQUIRE(vein_loop_test_memfd_truncate(fd2, 16u) == 0);
    REQUIRE(vein_loop_test_memfd_write(fd2, 8u, data, sizeof(data)) == (int32_t)sizeof(data));
    vein_loop_test_memfd_close(fd2);
    return 0;
}

static int test_socketpair_guards(void) {
    int32_t srv = -1;
    int32_t cli = -1;
    REQUIRE(vein_loop_test_socketpair(NULL, &cli) == -EINVAL);
    REQUIRE(vein_loop_test_socketpair(&srv, NULL) == -EINVAL);
    REQUIRE(vein_loop_test_socketpair(NULL, NULL) == -EINVAL);
    REQUIRE(vein_loop_test_shm_client_hello(-1) == -EINVAL);
    REQUIRE(vein_loop_test_shm_client_attach(-1, 5, 4096u, 16u, 16u, 64u) == -EINVAL);

    REQUIRE(vein_loop_test_socketpair(&srv, &cli) == 0);
    REQUIRE(srv >= 0);
    REQUIRE(cli >= 0);
    REQUIRE(vein_loop_test_shm_client_attach(cli, -1, 4096u, 16u, 16u, 64u) == -EINVAL);
    // Non-negative memfd but no server reply yet -> phase 2 returns -2.
    REQUIRE(vein_loop_test_shm_client_attach(cli, 0, 4096u, 16u, 16u, 64u) == -2);

    REQUIRE(close(srv) == 0);
    REQUIRE(close(cli) == 0);
    return 0;
}

static int test_shm_client_end_to_end(void) {
    uint64_t disp = vein_wl_display_create();
    REQUIRE(disp != 0u);

    uint32_t comp_global = vein_wl_global_create(
        disp, VEIN_IFACE_wl_compositor, 6u, VEIN_CLIENT_CAP_DEFAULT, 0u);
    REQUIRE(comp_global != 0u);
    REQUIRE(vein_wl_shm_init(disp) == 0);

    int32_t srv_fd = -1;
    int32_t cli_fd = -1;
    REQUIRE(vein_loop_test_socketpair(&srv_fd, &cli_fd) == 0);
    uint64_t cid = vein_wl_client_create_fd(disp, srv_fd, VEIN_CLIENT_CAP_DEFAULT);
    REQUIRE(cid != 0u);

    // Phase 1: client asks for registry + sync, server advertises wl_compositor
    // (via vein_wl_core) and wl_shm (via wl_display_init_shm).
    REQUIRE(vein_loop_test_shm_client_hello(cli_fd) == 0);
    REQUIRE(vein_wl_dispatch_once(disp, 50) >= 0);

    VeinWlEvent ev;
    uint8_t payload[512];
    // Phase 1 requests (wl_display.get_registry/sync) are handled internally by
    // libwayland-server; drain the CLIENT_CONNECT notification before phase 2.
    while (vein_wl_pop_event(disp, &ev, payload, sizeof(payload)) > 0) {
    }

    // Phase 2: attach a 16x16 ARGB8888 SHM buffer backed by a 4096-byte memfd.
    int32_t memfd = vein_loop_test_memfd_create("vein-shm-e2e", 4096u);
    REQUIRE(memfd >= 0);
    uint8_t pixels[1024];
    memset(pixels, 0xAB, sizeof(pixels));
    REQUIRE(vein_loop_test_memfd_write(memfd, 0u, pixels, sizeof(pixels)) == (int32_t)sizeof(pixels));

    REQUIRE(vein_loop_test_shm_client_attach(cli_fd, memfd, 4096u, 16u, 16u, 64u) == 0);
    REQUIRE(vein_wl_dispatch_once(disp, 50) >= 0);

    uint64_t attached_buf_id = 0u;
    int saw_compositor_bind = 0;
    int saw_attach = 0;
    while (vein_wl_pop_event(disp, &ev, payload, sizeof(payload)) > 0) {
        if (ev.kind == VEIN_WL_EV_GLOBAL_BIND && ev.iface_idx == VEIN_IFACE_wl_compositor) {
            saw_compositor_bind++;
        }
        if (ev.kind == VEIN_WL_EV_REQUEST &&
            ev.iface_idx == VEIN_IFACE_wl_surface &&
            ev.opcode == 1u) {
            REQUIRE(ev.arg_count >= 1u);
            attached_buf_id = ev.args[0].obj_id;
            saw_attach++;
        }
    }
    REQUIRE(saw_compositor_bind >= 1);
    REQUIRE(saw_attach == 1);
    REQUIRE(attached_buf_id != 0u);

    // The bound buffer must be a real 16x16x4 SHM buffer with our pixels.
    REQUIRE(vein_wl_shm_buffer_size(attached_buf_id) == (uint32_t)sizeof(pixels));
    uint8_t copied[1024];
    memset(copied, 0, sizeof(copied));
    VeinShmCopyMeta meta;
    memset(&meta, 0, sizeof(meta));
    REQUIRE(vein_wl_shm_copy_buffer(attached_buf_id, copied, sizeof(copied), &meta) == 0);
    REQUIRE(meta.width == 16u);
    REQUIRE(meta.height == 16u);
    REQUIRE(meta.stride == 64u);
    REQUIRE(meta.data_len == (uint32_t)sizeof(pixels));
    REQUIRE(memcmp(copied, pixels, sizeof(pixels)) == 0);

    vein_loop_test_memfd_close(memfd);
    REQUIRE(close(cli_fd) == 0);
    vein_wl_display_destroy(disp);
    return 0;
}

int main(void) {
    int failures = 0;
    failures += test_signal_signalfd_and_poll();
    failures += test_memfd_helpers();
    failures += test_socketpair_guards();
    failures += test_shm_client_end_to_end();
    if (failures != 0) {
        fprintf(stderr, "c_loop_signal_and_memfd: %d test group(s) failed\n", failures);
        return 1;
    }
    printf("c_loop_signal_and_memfd: all tests passed\n");
    return 0;
}
