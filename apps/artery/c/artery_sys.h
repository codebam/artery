/* SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef ARTERY_SYS_H
#define ARTERY_SYS_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Process exit skipping glibc atexit handlers (avoids WebKit wrong-thread abort). */
void artery_sys_exit_now(int32_t code);

/* Raise soft RLIMIT_NOFILE up to min(rlim_max, target_soft) without lowering an already-higher limit.
 * Returns effective soft limit (>= 0) on success or -errno on error. */
int32_t artery_sys_raise_nofile(uint32_t target_soft);

/* Return effective UID of current process. */
uint32_t artery_sys_geteuid(void);

/* Return current process ID. */
int32_t artery_sys_getpid(void);

/* Return monotonic clock in nanoseconds. */
uint64_t artery_sys_monotonic_ns(void);

/* Return realtime clock in seconds. */
int64_t artery_sys_realtime_sec(void);

/* Dynamic PAM authenticator backed by dlopen("libpam.so.0"). */
typedef struct ArteryPamHandle ArteryPamHandle;

/* Open libpam.so.0 and resolve the 6 PAM entrypoints. Returns NULL on failure. */
ArteryPamHandle *artery_pam_open(char *err_buf, size_t err_cap);

/* Close a previously opened PAM handle. Safe on NULL. */
void artery_pam_close(ArteryPamHandle *handle);

/* Run pam_start / pam_authenticate / pam_acct_mgmt / pam_end.
 * Returns 0 on success, non-zero PAM error code on failure (message written to err_buf). */
int32_t artery_pam_authenticate(
    ArteryPamHandle *handle,
    const char *service,
    const char *user,
    const char *password,
    char *err_buf,
    size_t err_cap
);

/* Resolve current user name from getpwuid_r(geteuid()). Returns bytes written or <0. */
int32_t artery_sys_current_user(char *out_buf, size_t out_cap);

/* Return 1 if /etc/pam.d/<service> exists and is readable, 0 otherwise. */
int32_t artery_sys_pam_service_exists(const char *service);

/* Non-blocking single-worker PAM authentication (keeps compositor loop smooth during pam_fail_delay).
 * submit returns 0 if queued, 1 if another attempt is already in flight, <0 on error. */
int32_t artery_pam_async_submit(
    uint64_t generation,
    const char *service,
    const char *user,
    const char *password
);

/* Poll for a completed async PAM verdict. Returns 1 if a result was popped, 0 if none ready. */
int32_t artery_pam_async_poll(
    uint64_t *out_generation,
    int32_t *out_ok,
    char *err_buf,
    size_t err_cap
);

/* Return 1 if an async PAM check is currently running or has an unpolled result. */
int32_t artery_pam_async_in_flight(void);

/* Create connected AF_UNIX SOCK_STREAM|SOCK_CLOEXEC socket pair.
 * Writes fd0, fd1 into out_fds[2]. Returns 0 on success or -errno. */
int32_t artery_sys_socketpair(int32_t *out_fds);

/* Query SO_PEERCRED for a connected AF_UNIX socket.
 * Writes pid, uid, gid. Returns 0 on success or -errno. */
int32_t artery_sys_peercred(
    int32_t fd,
    int32_t *out_pid,
    uint32_t *out_uid,
    uint32_t *out_gid
);

/* Listen on a private 0600 AF_UNIX SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK socket.
 * Unlinks any stale regular socket at path only if caller passes unlink_existing != 0.
 * Returns listening fd >= 0 on success or -errno. */
int32_t artery_sys_unix_listen(const char *path, int32_t backlog, int32_t unlink_existing);

/* Connect to an AF_UNIX SOCK_STREAM|SOCK_CLOEXEC socket (nonblock if nonblock != 0).
 * Returns fd >= 0 on success or -errno. */
int32_t artery_sys_unix_connect(const char *path, int32_t nonblock);

/* Accept a pending client on a listening AF_UNIX socket with SOCK_CLOEXEC|SOCK_NONBLOCK.
 * Returns client fd >= 0, 0 if EAGAIN/EWOULDBLOCK? No: returns -EAGAIN on would-block. */
int32_t artery_sys_unix_accept(int32_t listen_fd);

/* Nonblocking read into buf. Returns bytes >= 0, or -errno (e.g. -EAGAIN). */
int64_t artery_sys_fd_read(int32_t fd, uint8_t *buf, size_t cap);

/* Nonblocking write from buf. Returns bytes >= 0, or -errno (e.g. -EAGAIN). */
int64_t artery_sys_fd_write(int32_t fd, const uint8_t *buf, size_t len);

/* Write all bytes from buf over an AF_UNIX socket, optionally attaching one SCM_RIGHTS fd
 * (pass attach_fd < 0 to send without ancillary data). Returns 0 or -errno. */
int32_t artery_sys_fd_send_with_fd(int32_t sock_fd, const uint8_t *buf, size_t len, int32_t attach_fd);

/* Receive bytes and any attached SCM_RIGHTS fds (MSG_CMSG_CLOEXEC) from an AF_UNIX socket.
 * Excess fds beyond max_fds are closed cleanly. Returns bytes >= 0, or -errno. */
int64_t artery_sys_fd_recv_with_fds(
    int32_t sock_fd,
    uint8_t *buf,
    size_t cap,
    int32_t *out_fds,
    uint32_t max_fds,
    uint32_t *out_fd_count
);

/* Close an fd safely (retries EINTR ignored per POSIX close). Returns 0 or -errno. */
int32_t artery_sys_fd_close(int32_t fd);

/* Set O_NONBLOCK on an fd. Returns 0 or -errno. */
int32_t artery_sys_fd_set_nonblock(int32_t fd, int32_t nonblock);

/* Poll a single fd for readability (events & 1) or writability (events & 2) with timeout_ms.
 * Returns bitmask (1=readable, 2=writable, 4=hup/err), 0 on timeout, or -errno. */
int32_t artery_sys_fd_poll(int32_t fd, int32_t events, int32_t timeout_ms);

/* Unlink a filesystem path. Returns 0 or -errno. */
int32_t artery_sys_unlink(const char *path);

/* Check lstat on a Unix socket path: returns 0 if private 0600 socket owned by euid,
 * 1 if symlink, 2 if not a socket, 3 if wrong uid, 4 if wrong mode, or -errno. */
int32_t artery_sys_validate_unix_socket(const char *path, uint32_t *out_uid, uint32_t *out_mode);

/* Read /proc/<pid>/exe canonical link into out_buf. Returns length >= 0 or -errno. */
int32_t artery_sys_peer_exe(int32_t pid, char *out_buf, size_t out_cap);

/* Read /proc/self/exe canonical link into out_buf. Returns length >= 0 or -errno. */
int32_t artery_sys_self_exe(char *out_buf, size_t out_cap);

/* Return parent process ID of the calling process. */
int32_t artery_sys_getppid(void);

/* Return 1 if pid == ancestor_pid or pid is a live descendant of ancestor_pid
 * (walking /proc/<pid>/stat ppid with monotonic starttime check), else 0. */
int32_t artery_sys_pid_is_same_or_descendant(int32_t pid, int32_t ancestor_pid);

/* Create an inotify instance (IN_NONBLOCK | IN_CLOEXEC). Returns fd >= 0 or -errno. */
int32_t artery_sys_inotify_init(void);

/* Add watch for IN_CLOSE_WRITE | IN_MOVED_TO | IN_CREATE | IN_DELETE | IN_ATTRIB.
 * Returns watch descriptor >= 0 or -errno. */
int32_t artery_sys_inotify_add_watch(int32_t inotify_fd, const char *path);

/* Drain pending inotify events. Returns count of events read (>= 0) or -errno. */
int32_t artery_sys_inotify_drain(int32_t inotify_fd);

/* Drain all pending inotify events, returning 1 if any event names target_name with
 * a content/lifecycle change (or on queue overflow), 0 otherwise, or -errno. */
int32_t artery_sys_inotify_drain_match(int32_t inotify_fd, const char *target_name);

/* Remove an inotify watch descriptor. Returns 0 or -errno. */
int32_t artery_sys_inotify_rm_watch(int32_t inotify_fd, int32_t wd);

/* Spawn a child executable with argv (NULL-terminated), optional envp (NULL to inherit),
 * and an optional inherited Wayland socket fd placed at inherit_fd_target (>= 0).
 * Writes child pid into *out_pid. Returns 0 on success or -errno. */
int32_t artery_sys_spawn_child(
    const char *exec_path,
    const char *const *argv,
    const char *const *envp,
    int32_t inherit_fd_src,
    const char *inherit_env_key,
    int32_t *out_pid
);

/* Nonblocking waitpid(WNOHANG).
 * Returns 0 if still running, 1 if exited (exit code in *out_status),
 * 2 if signaled (signal in *out_status), or -errno. */
int32_t artery_sys_try_wait(int32_t pid, int32_t *out_status);

/* Send a POSIX signal to pid. Returns 0 or -errno. */
int32_t artery_sys_kill(int32_t pid, int32_t sig);

/* Volatile zero memory (for clearing password buffers before drop). */
void artery_sys_zero(void *ptr, size_t len);

/* Sleep for duration_ms milliseconds (handles EINTR). */
void artery_sys_sleep_ms(uint32_t duration_ms);

/* Flush stdout and stderr. */
void artery_sys_flush_stdio(void);

/* Return 1 for debug/dev builds (honour VIEWPORT_IPC_TRUST_EXE), 0 for release builds. */
int32_t artery_sys_is_debug_build(void);

/* Canonicalize path via realpath(3). Returns length >= 0 or -errno. */
int32_t artery_sys_realpath(const char *path, char *out_buf, size_t out_cap);

/* Spawn an out-of-process shell executable with explicit WAYLAND_DISPLAY / IPC
 * socket / XDG session / DISPLAY / VIEWPORT_LOG / VIEWPORT_SHELL_URL /
 * GDK_BACKEND=wayland and optional inherited WAYLAND_SOCKET fd overlays built in
 * the parent (never via global setenv).
 * Writes child pid to *out_pid. Returns 0 on success or -errno. */
int32_t artery_sys_spawn_shell(
    const char *exec_path,
    const char *wayland_display,
    const char *ipc_socket,
    const char *shell_url,
    const char *runtime_dir,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log,
    int32_t wayland_fd_src,
    int32_t *out_pid
);

/* Create an in-memory memfd (sealed read-only after write) containing a minimal valid
 * XKB keymap string for wl_keyboard.keymap. Returns fd >= 0 or -errno. */
int32_t artery_sys_create_keymap_fd(const char *keymap_data, size_t len);

/* Write formatted log line directly to stderr and flush immediately. */
void artery_sys_eprint_raw(const char *msg, size_t len);

/* Create a nonblocking CLOEXEC pipe pair (out_fds[0]=read, out_fds[1]=write). */
int32_t artery_sys_pipe(int32_t *out_fds);

/* Spawn `/bin/sh -c cmd` in the background with explicit session env overlays
 * built in the parent. Returns 0 on success or -errno. */
int32_t artery_sys_spawn_sh(
    const char *cmd,
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log,
    int32_t *out_pid
);

/* Write all bytes to fd (handles EINTR/EAGAIN with short poll timeout). Returns 0 or -errno. */
int32_t artery_sys_fd_write_all(int32_t fd, const uint8_t *buf, size_t len);

/* Return 1 if path exists (stat succeeds), 0 otherwise. */
int32_t artery_sys_file_exists(const char *path);

/* Read a regular file into buf (up to cap bytes). Returns bytes read (>= 0),
 * -ENOENT if missing, -EFBIG if the file exceeds cap, or -errno. */
int64_t artery_sys_read_file_bounded(const char *path, uint8_t *buf, size_t cap);

/* Write text/bytes to path (0644, truncating). Returns 0 or -errno. */
int32_t artery_sys_write_file(const char *path, const uint8_t *buf, size_t len);

/* Ensure path is a getuid()-owned non-symlink directory with mode 0700 (creates if missing). */
int32_t artery_sys_ensure_private_dir_0700(const char *path);

/* Exclusive O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC 0600 write; unlinks partial file on error. */
int32_t artery_sys_write_file_exclusive(const char *path, const uint8_t *buf, size_t len);

/* Fast C BGRA/XRGB8888 surface blit onto framebuffer. */
void artery_sys_blit_surface(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t src_x,
    int32_t src_y
);

/* Fast C BGRA/XRGB8888 surface blit onto framebuffer with global opacity (0..255). */
void artery_sys_blit_surface_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t src_x,
    int32_t src_y,
    uint8_t alpha
);

/* Fast C scaled surface blit (wp_viewport + buffer_scale) with XRGB/ARGB/XBGR/ABGR support. */
void artery_sys_blit_surface_scaled(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t dst_w,
    int32_t dst_h,
    int32_t src_x,
    int32_t src_y,
    int32_t src_w,
    int32_t src_h,
    uint8_t alpha
);

/* Fast C solid rectangle fill with alpha blending onto BGRA framebuffer. */
void artery_sys_fill_rect_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    uint8_t b,
    uint8_t g,
    uint8_t r,
    uint8_t a
);

/* Copy w x h RGBA8 pixels into a BGRA/XRGB8888 framebuffer (alpha=0xff) at (dst_x, dst_y)
 * with bounds clipping against (fb_w, fb_h) and dst_len/src_len; flip row order if flip_y != 0. */
void artery_sys_rgba_to_bgra_region(
    uint8_t *dst_bgra,
    size_t dst_len,
    int32_t fb_w,
    int32_t fb_h,
    const uint8_t *src_rgba,
    size_t src_len,
    int32_t dst_x,
    int32_t dst_y,
    int32_t w,
    int32_t h,
    int32_t flip_y
);

/* Draw a clipped 4-edge rectangular border of thickness pixels with alpha blending. */
void artery_sys_draw_border_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    int32_t thickness,
    uint8_t b,
    uint8_t g,
    uint8_t r,
    uint8_t a
);

/* Scan XDG .desktop files matching filter (case-insensitive) into JSON array out_buf. */
int32_t artery_sys_scan_desktop_apps(const char *filter, uint8_t *out_buf, size_t out_cap);

/* Launch a .desktop app by its desktop file id (e.g. "firefox.desktop") with
 * explicit session env overlays built in the parent. Returns 0 or -errno. */
int32_t artery_sys_launch_desktop_app_env(
    const char *app_id,
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log
);

/* Compatibility wrapper launching with the inherited parent environ. */
int32_t artery_sys_launch_desktop_app(const char *app_id);

/* Fast C 32-bit BGRA framebuffer fill. */
void artery_sys_fill_bg(uint8_t *dst, size_t dst_len, uint8_t b, uint8_t g, uint8_t r);

/* Sample system telemetry (CPU, memory, load, net, disks, PipeWire volume) into a
 * JSON object matching status.update. Returns bytes written (>= 0) or -errno. */
int32_t artery_sys_sample_status(uint8_t *out_buf, size_t out_cap);

/* Adjust or toggle mute on PipeWire default audio sink/source via wpctl.
 * target: "sink" or "source"/"mic". Returns 0 on success or -errno. */
int32_t artery_sys_set_volume(const char *target, int32_t delta_pct, int32_t mute_toggle);

/* Return (creating lazily) an EFD_NONBLOCK|EFD_CLOEXEC eventfd signaled whenever the
 * background status worker publishes a new status.update snapshot. Returns fd >= 0 or -errno. */
int32_t artery_sys_status_async_wake_fd(void);

/* Queue a non-blocking telemetry sample on the background status worker thread.
 * Returns 0 on success or -errno. Never blocks on /proc, statvfs, or wpctl. */
int32_t artery_sys_status_async_request(void);

/* Configure the explicit session env overlays used by status/volume helper
 * child processes (wpctl). Values are copied into worker state under its mutex. */
int32_t artery_sys_status_async_configure_env(
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log
);

/* Queue a non-blocking PipeWire volume/mute adjustment followed immediately by a fresh
 * telemetry sample on the serialized background status worker thread.
 * Returns 0 on success or -errno (e.g. -EINVAL for unknown target). */
int32_t artery_sys_status_async_set_volume(
    const char *target,
    int32_t delta_pct,
    int32_t mute_toggle
);

/* Non-blocking poll for a newly completed status.update JSON snapshot from the background
 * worker (drains the wake eventfd). Returns bytes written (>0), 0 if none ready, or -errno. */
int32_t artery_sys_status_async_poll(uint8_t *out_buf, size_t out_cap);

/* Non-blocking copy of the most recently completed status.update JSON snapshot, if any.
 * Returns bytes written (>0), 0 if no sample has completed yet, or -errno. */
int32_t artery_sys_status_async_cached(uint8_t *out_buf, size_t out_cap);

#ifdef __cplusplus
}
#endif

#endif /* ARTERY_SYS_H */
